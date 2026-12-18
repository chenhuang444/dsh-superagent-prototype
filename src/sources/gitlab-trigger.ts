/** Normalizes GitLab Issues, merge requests, notes, review decisions and pipeline changes into domain Triggers. */
import { z } from 'zod'
import { key, type ChannelRef, type Trigger } from '../core/index.ts'
import { addressOf, byAgent, type GitlabIdentity } from './gitlab-identity.ts'
export { mentions } from './gitlab-identity.ts'

export const SOURCE = 'gitlab'
/** A repository as GitLab triggers and reply addresses name it: companion repositories carry their id and project path. */
export interface RepoRef { id: string; project: string }
/** The companion repository a reference names, or undefined for the primary repository (`main`), which carries none. */
const companion = (repo?: RepoRef): RepoRef | undefined => repo && repo.id !== 'main' ? repo : undefined
/**
 * Issue and MR iids are separate sequences, so a Thread id names the kind: `issue:12`, `mr:34`; a companion repository
 * prefixes its id, as `web:issue:12` and `web:mr:34`.
 */
export const threadId = (isMr: boolean, iid: number, repoId?: string): string =>
  `${repoId && repoId !== 'main' ? `${repoId}:` : ''}${isMr ? 'mr' : 'issue'}:${iid}`
/** A GitLab Issue or MR Thread id split into its repository, kind and iid. */
export interface ParsedThread { repoId: string; isMr: boolean; iid: number }
/** Splits `mr:34`, `issue:12`, `web:mr:34` or `web:issue:12`; undefined for any other id (the primary repository has no prefix). */
export function parseThreadId(thread: string): ParsedThread | undefined {
  const match = /^(?:([a-z][a-z0-9-]{0,31}):)?(issue|mr):([1-9]\d*)$/.exec(thread)
  if (!match || match[1] === 'main') return undefined
  return { repoId: match[1] ?? 'main', isMr: match[2] === 'mr', iid: Number(match[3]) }
}
/** Splits a default-branch pipeline Thread id: `ci:<branch>`, or `ci:<repoId>:<branch>` for a companion repository. */
export function parseCiThread(thread: string): { repoId: string; branch: string } | undefined {
  const match = /^ci:(?:([a-z][a-z0-9-]{0,31}):)?(.+)$/.exec(thread)
  if (!match || match[1] === 'main') return undefined
  return { repoId: match[1] ?? 'main', branch: match[2]! }
}
/**
 * The GitLab reply address: an Issue or MR, the discussion a reply goes into, and what an acknowledgement reacts to: `note`,
 * the id of the person's note, or `description` for a new Issue's or MR's own text. A companion repository's address also
 * names its `repo` id and `project` path; the primary repository's address carries neither.
 */
export const gitlabChannel = (isMr: boolean, iid: number, discussion?: string, url?: string,
  react: { note: string } | { description: 'true' } | Record<string, never> = {}, repo?: RepoRef): ChannelRef => {
  const name = companion(repo)
  return { source: SOURCE, thread: `${SOURCE}:${threadId(isMr, iid, name?.id)}`,
    address: { kind: isMr ? 'mr' : 'issue', iid: String(iid), ...discussion ? { discussion } : {}, ...url ? { url } : {}, ...react,
      ...name ? { repo: name.id, project: name.project } : {} } }
}
/** The web page of an Issue or MR on the server at `url` (`https://host[:port]`). */
export const gitlabPage = (url: string, repository: string, isMr: boolean, iid: number): string =>
  `${url}/${repository}/-/${isMr ? 'merge_requests' : 'issues'}/${iid}`
/** GitLab returns a deleted account as `null`; it shows it as the Ghost User. */
export const UserSchema = z.looseObject({ username: z.string(), bot: z.boolean().nullish() }).nullable()
  .transform(user => user ?? { username: 'ghost' })
export type GitlabUser = z.infer<typeof UserSchema>
/** An Issue or MR as the list and single-item endpoints return it. */
export const ItemSchema = z.looseObject({
  iid: z.number().int().positive(), title: z.string(), description: z.string().nullish(), state: z.string(), web_url: z.string(),
  author: UserSchema, created_at: z.string(), updated_at: z.string().nullish(),
})
export type GitlabItem = z.infer<typeof ItemSchema>
/** A note; a diff note carries its `position` in the MR's diff. */
export const NoteSchema = z.looseObject({
  id: z.number(), body: z.string().nullish(), author: UserSchema, created_at: z.string(), updated_at: z.string().nullish(),
  system: z.boolean().nullish(), type: z.string().nullish(),
  position: z.looseObject({ new_path: z.string().nullish(), new_line: z.number().nullish(), old_path: z.string().nullish(),
    old_line: z.number().nullish() }).nullish(),
  resolvable: z.boolean().nullish(), resolved: z.boolean().nullish(),
})
export type GitlabNote = z.infer<typeof NoteSchema>
/** A discussion; its notes are read one by one so one unreadable note does not hide the others. */
export const DiscussionSchema = z.looseObject({ id: z.string(), individual_note: z.boolean().nullish(), notes: z.array(z.unknown()) })
export type GitlabDiscussion = z.infer<typeof DiscussionSchema>
export interface ItemRef { iid: number; isMr: boolean; url: string; mrAuthor?: string; repo?: RepoRef }
/**
 * True when GitLab reports a person rather than a bot: not `bot`, and not a bot name such as `ci_bot` or a project or group
 * access token's `project_12_bot_…`.
 */
export const isHumanUser = (user: { username: string; bot?: boolean | null | undefined }): boolean =>
  !user.bot && !/(_bot$|^(project|group)_\d+_bot)/i.test(user.username)
/** The system notes that are review decisions; other system notes (pushes, label changes) are no event. */
const REVIEW = /^(approved this merge request|unapproved this merge request|requested changes)\b/i
/** The kind of a note's Trigger, or undefined for a system note that is no review decision. */
export function noteKind(note: Pick<GitlabNote, 'system' | 'type' | 'body'>): 'note' | 'diff' | 'review' | undefined {
  if (note.system) return REVIEW.test(note.body ?? '') ? 'review' : undefined
  return note.type === 'DiffNote' ? 'diff' : 'note'
}
/** The file and line of a diff note: the new side, or the old side for a removed line. */
export function notePlace(note: GitlabNote): { path: string; line?: number } | undefined {
  const position = note.position
  const path = position?.new_path ?? position?.old_path
  const line = position?.new_line ?? position?.old_line
  return path ? { path, ...line != null ? { line } : {} } : undefined
}
const author = (user: GitlabUser, body: string | null | undefined, agent: GitlabIdentity) =>
  ({ actor: { source: SOURCE, id: user.username }, human: isHumanUser(user) && !byAgent(user.username, body, agent) })
/**
 * The address flags a Trigger carries in its `meta`: `otherAgent` when a personal-mode trigger line names another agent,
 * `ownerOnly` when the note only asks the operator as a person (see `addressOf`). An addressed note carries its `addressed`
 * field on the Trigger itself and no flag here.
 */
const addressMeta = (address: ReturnType<typeof addressOf>) => address === 'other-agent' ? { otherAgent: true }
  : address === 'owner-only' ? { ownerOnly: true } : {}
/**
 * Builds the Trigger of a note in `discussion`; none for the agent's own note (`byAgent`), a system note that is no review
 * decision, or an empty one. A note keeps its id when edited or resolved, so a later read of it is a duplicate. Under
 * `personal`, a trigger line for another agent sets `meta.otherAgent`, which leaves it out of intake; one that only mentions
 * the operator sets `meta.ownerOnly`, which keeps it for the person unless the agent has joined the discussion.
 */
export function noteTrigger(note: GitlabNote, discussion: Pick<GitlabDiscussion, 'id' | 'individual_note'>, ref: ItemRef,
  agent: GitlabIdentity): Trigger | undefined {
  const kind = noteKind(note)
  if (!kind || (kind !== 'review' && byAgent(note.author.username, note.body, agent))) return undefined
  // A review decision is a system note, which carries no marker: the agent's account decided it only under `dedicated`.
  if (kind === 'review' && agent.identity === 'dedicated' && byAgent(note.author.username, note.body, agent)) return undefined
  const place = kind === 'diff' ? notePlace(note) : undefined
  const text = [place ? `${place.path}${place.line != null ? `:${place.line}` : ''}` : '', note.body ?? ''].filter(Boolean).join('\n\n')
  if (!text) return undefined
  const url = `${ref.url}#note_${note.id}`
  const repo = companion(ref.repo)
  const thread = threadId(ref.isMr, ref.iid, repo?.id)
  // A reply to a standard comment goes into its discussion too, which GitLab turns into a thread; a review decision is a
  // system note, which takes no reply or reaction.
  const review = kind === 'review'
  const address = review ? undefined : addressOf(note.body ?? '', agent, note.author.username)
  return { id: key('gitlab-note', thread, String(note.id)), source: SOURCE, threads: [{ source: SOURCE, id: thread }],
    ...author(note.author, review ? '' : note.body, agent), at: note.created_at, text,
    ...address === 'addressed' ? { addressed: 'mention' as const } : {},
    channel: gitlabChannel(ref.isMr, ref.iid, review ? undefined : discussion.id, url, review ? {} : { note: String(note.id) }, repo), url,
    meta: { iid: ref.iid, isMr: ref.isMr, kind, noteId: note.id, discussionId: discussion.id, ...repo ? { repoId: repo.id } : {},
      ...discussion.individual_note ? { individual: true } : {}, ...ref.mrAuthor ? { mrAuthor: ref.mrAuthor } : {},
      ...place ? { path: place.path, line: place.line ?? null } : {}, ...address ? addressMeta(address) : {} } }
}
/** The text of an Issue or MR that may address the agent: its description, and under `personal` its title too. */
const itemAddress = (item: Pick<GitlabItem, 'title' | 'description' | 'author'>, agent: GitlabIdentity) =>
  addressOf(agent.identity === 'personal' ? `${item.title}\n${item.description ?? ''}` : item.description ?? '', agent, item.author.username)
/** True when a new Issue or merge request's title and description address the agent. */
export const itemAddressed = (item: Pick<GitlabItem, 'title' | 'description' | 'author'>, agent: GitlabIdentity): boolean =>
  itemAddress(item, agent) === 'addressed'
/**
 * Builds the Trigger of a new Issue's or MR's title and description; Issues and MRs have ids of their own. A companion
 * repository's Trigger id and `meta.repoId` name its repository, and its Thread id is prefixed with it. A personal-mode
 * description that addresses another agent sets `meta.otherAgent`; one that only mentions the operator sets `meta.ownerOnly`.
 */
export function itemTrigger(item: GitlabItem, isMr: boolean, agent: GitlabIdentity, repo?: RepoRef): Trigger {
  const body = item.description ?? ''
  const address = itemAddress(item, agent)
  const name = companion(repo)
  const thread = threadId(isMr, item.iid, name?.id)
  return { id: key(isMr ? 'gitlab-mr' : 'gitlab-issue', name ? `${name.id}:${item.iid}` : String(item.iid)), source: SOURCE,
    threads: [{ source: SOURCE, id: thread }],
    ...author(item.author, body, agent), at: item.created_at, text: `${item.title}\n\n${body}`,
    ...address === 'addressed' ? { addressed: 'mention' as const } : {},
    channel: gitlabChannel(isMr, item.iid, undefined, item.web_url, { description: 'true' }, name), url: item.web_url,
    meta: { iid: item.iid, isMr, kind: isMr ? 'mr' : 'issue', ...name ? { repoId: name.id } : {},
      ...isMr ? { mrAuthor: item.author.username } : {}, ...addressMeta(address) } }
}
/** Builds the Trigger of a change of an MR's pipeline; CI has no sender. */
export function ciTrigger(mr: { iid: number; web_url: string; author: { username: string } }, revision: number, summary: string,
  repo?: RepoRef): Trigger {
  const name = companion(repo)
  const thread = threadId(true, mr.iid, name?.id)
  return { id: key('gitlab-ci', thread, String(revision)), source: SOURCE, threads: [{ source: SOURCE, id: thread }],
    actor: { source: SOURCE, id: '' }, human: false, at: new Date().toISOString(), text: summary,
    channel: gitlabChannel(true, mr.iid, undefined, undefined, {}, name), url: mr.web_url,
    meta: { iid: mr.iid, isMr: true, ...name ? { repoId: name.id } : {}, mrAuthor: mr.author.username, ci: true, revision } }
}
/** Builds the Trigger of a change of the default branch's pipeline; nobody asked there, so it has no `channel`. */
export function branchCiTrigger(branch: string, revision: number, summary: string, url: string, repo?: RepoRef): Trigger {
  const name = companion(repo)
  const thread = name ? `ci:${name.id}:${branch}` : `ci:${branch}`
  return { id: key('gitlab-ci', name ? `branch:${name.id}:${branch}` : `branch:${branch}`, String(revision)), source: SOURCE,
    threads: [{ source: SOURCE, id: thread }], actor: { source: SOURCE, id: '' }, human: false, at: new Date().toISOString(), text: summary, url,
    meta: { ci: true, branch, revision, ...name ? { repoId: name.id } : {} } }
}
