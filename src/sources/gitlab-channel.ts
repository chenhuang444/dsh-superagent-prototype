/** GitLab outbound channel: notes on Issues and MRs, replies into their discussions, and acknowledgement and completion reactions, under the agent account. */
import { z } from 'zod'
import type { OutboundMessage } from '../core/index.ts'
import { CliError, type Commands } from '../infra/commands.ts'
import { sameName } from '../infra/text.ts'
import { markerOf, signedBody } from './gitlab-identity.ts'
import { gitlabForRepo } from '../deployment.ts'
import type { SourceContext } from './host.ts'
import type { ChannelLink, ChannelLinks } from './kind.ts'
import { gitlabPage } from './gitlab-trigger.ts'

const NoteSchema = z.looseObject({ id: z.number(), body: z.string().nullish(), author: z.looseObject({ username: z.string() }).nullish() })
/** True when GitLab refuses notes for good: the Issue or MR is locked (403 naming it). 404 is retried, as on GitHub. */
const gone = (error: unknown): boolean => error instanceof CliError && error.code === 403 && /locked/i.test(error.message)
const missing = (error: unknown): boolean => error instanceof CliError && error.code === 404
/** The reaction an acknowledgement leaves on the person's note, Issue or MR in place of a note: 👀, seen and taken up. */
export const ACK_EMOJI = 'eyes'
/** The reaction a completion leaves in place of 👀: ✅, the agent's part done and ready for review. */
export const DONE_EMOJI = 'white_check_mark'
const AwardSchema = z.looseObject({ id: z.number(), name: z.string(), user: z.looseObject({ username: z.string() }).nullish() })
type Award = z.infer<typeof AwardSchema>
/** The award emoji path an address reacts to: the note, or the Issue or MR description; undefined when it names neither. */
const reactionPath = (address: Record<string, string>): string | undefined =>
  /^[1-9]\d*$/.test(address.note ?? '') ? `notes/${address.note}/award_emoji`
  : address.description === 'true' ? 'award_emoji' : undefined
/** Whether the address names a note or an Issue or MR description that an acknowledgement or its completion can react to. */
export const hasGitlabReactionTarget = (address: Record<string, string>): boolean => reactionPath(address) !== undefined
/** GitLab refuses these for good: an invalid emoji, a reaction it does not allow there, or a gone/forbidden target. */
const permanent = (error: unknown): boolean => error instanceof CliError && [400, 403, 404, 422].includes(error.code ?? 0)
const awards = async (commands: Commands, target: string): Promise<Award[]> => commands.gitlabPages(AwardSchema, `${target}?per_page=100`)
const own = (list: readonly Award[], login: string, name: string): Award[] =>
  list.filter(award => award.name === name && sameName(award.user?.username ?? '', login))
/**
 * Reacts to the note or the Issue or MR an acknowledgement answers, once: true when the account's 👀 or ✅ is there, false
 * when the note is gone, so the text goes out as a note instead. A ✅ already there means the response is complete, so a
 * late retry of the acknowledgement adds no 👀 after its completion.
 */
async function react(commands: Commands, login: string, target: string): Promise<boolean> {
  const reacted = async () => {
    const list = await awards(commands, target)
    return own(list, login, ACK_EMOJI).length > 0 || own(list, login, DONE_EMOJI).length > 0
  }
  if (await reacted().catch((error: unknown) => { if (missing(error)) return false; throw error })) return true
  try {
    await commands.gitlab(z.unknown(), target, '-X', 'POST', '-f', `name=${ACK_EMOJI}`)
    return true
  } catch (error) {
    // GitLab refuses a second reaction of the account, and a reaction it does not allow there; a gone note takes none. The
    // text then goes out as a note, unless the reaction is there.
    if (!permanent(error)) throw error
    return reacted().catch(() => false)
  }
}
/**
 * Replaces the account's own 👀 on `target` with ✅, once: true when the account's ✅ is there and its 👀 is gone, false
 * when the target is gone or GitLab refuses the reaction. A retry finds a ✅ added earlier and finishes removing the 👀,
 * and never touches another person's reactions.
 */
async function complete(commands: Commands, login: string, target: string): Promise<boolean> {
  let list: Award[]
  try { list = await awards(commands, target) } catch (error) { if (missing(error)) return false; throw error }
  if (!own(list, login, DONE_EMOJI).length) {
    try {
      await commands.gitlab(z.unknown(), target, '-X', 'POST', '-f', `name=${DONE_EMOJI}`)
    } catch (error) {
      if (!permanent(error)) throw error
      const after = await awards(commands, target).catch((again: unknown) => { if (missing(again)) return undefined; throw again })
      if (!after) return false
      if (!own(after, login, DONE_EMOJI).length) return false
      list = after
    }
  }
  for (const award of own(list, login, ACK_EMOJI)) {
    try {
      await commands.gitlab(`${target}/${award.id}`, '-X', 'DELETE')
    } catch (error) {
      if (error instanceof CliError && error.code === 404) continue
      if (!permanent(error)) throw error
      const after = await awards(commands, target).catch((again: unknown) => { if (missing(again)) return undefined; throw again })
      if (!after) return false
      if (!own(after, login, ACK_EMOJI).length) continue
      return false
    }
  }
  return true
}
/**
 * Posts a message once per message id. An acknowledgement reacts with {@link ACK_EMOJI} to the person's note, Issue or MR and
 * posts no text; a completion replaces the account's own 👀 with {@link DONE_EMOJI} on the same target and posts no text.
 * Anything else, or an acknowledgement with nothing to react to, is a note: into the address's discussion when it names one
 * (a top-level note when that discussion was deleted), else on the Issue or MR. A hidden marker in the body lets a retry find
 * a note an earlier attempt posted; under `personal` a visible signature above it says the agent wrote it, in the language of
 * the message. An address of a companion repository names it in `repo`, and its Issue or MR is read and written in that
 * repository's project.
 */
export async function sendGitlab(host: Pick<SourceContext, 'commands'>, message: OutboundMessage): Promise<'sent' | 'gone'> {
  const { kind, iid, discussion, repo } = message.channel.address
  if ((kind !== 'issue' && kind !== 'mr') || !/^[1-9]\d*$/.test(iid ?? '')) throw new Error('Missing GitLab reply target')
  const commands = host.commands.withRepo(repo || 'main')
  const gitlab = gitlabForRepo(commands.deployment, commands.repo)
  const { login } = gitlab
  const item = `${kind === 'mr' ? 'merge_requests' : 'issues'}/${iid}`
  const path = reactionPath(message.channel.address)
  const reaction = path ? `${item}/${path}` : undefined
  const marker = markerOf(message.id)
  const body = `body=${signedBody(gitlab, message.id, message.text)}`
  try {
    if (message.kind === 'acknowledgement' && reaction && await react(commands, login, reaction)) return 'sent'
    if (message.kind === 'completion') {
      if (!reaction) return 'sent'
      return await complete(commands, login, reaction) ? 'sent' : 'gone'
    }
    // The notes of an Issue or MR include those in its discussions, so one list finds an earlier attempt wherever it went.
    const notes = await commands.gitlabPages(NoteSchema, `${item}/notes?per_page=100`)
    if (notes.some(note => sameName(note.author?.username ?? '', login) && (note.body ?? '').includes(marker))) return 'sent'
    if (discussion && /^[0-9a-f]+$/i.test(discussion)) {
      const replied = await commands.gitlab(z.unknown(), `${item}/discussions/${discussion}/notes`, '-X', 'POST', '-f', body)
        .then(() => true, (error: unknown) => { if (missing(error)) return false; throw error })
      if (replied) return 'sent'
    }
    await commands.gitlab(z.unknown(), `${item}/notes`, '-X', 'POST', '-f', body)
    return 'sent'
  } catch (error) {
    if (gone(error)) return 'gone'
    throw error
  }
}
/**
 * The page of the address's Issue or MR, or of its note; empty while the deployment's GitLab address is unknown. A companion
 * address names its own project, so the link points at that repository and the label names it.
 */
export function gitlabLink(address: Record<string, string>, links: ChannelLinks): ChannelLink {
  const isMr = address.kind === 'mr'
  const iid = Number(address.iid)
  const repo = address.repo
  const project = address.project || links.repository
  const name = `${isMr ? '!' : '#'}${address.iid ?? ''}`
  const labelName = repo ? `${repo}${name}` : name
  const server = links.gitlab?.repos?.[repo ?? 'main'] ?? links.gitlab?.url
  const page = server && project && iid ? gitlabPage(server, project, isMr, iid) : ''
  return { url: address.url ?? page,
    label: address.discussion ? { zh: `GitLab ${labelName} 的讨论`, en: `Discussion on GitLab ${labelName}` } : { zh: `GitLab ${labelName}`, en: `GitLab ${labelName}` } }
}
