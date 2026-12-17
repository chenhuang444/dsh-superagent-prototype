/** GitLab outbound channel: notes on Issues and MRs, replies into their discussions, and acknowledgement reactions, under the agent account. */
import { z } from 'zod'
import type { OutboundMessage } from '../core/index.ts'
import { CliError, type Commands } from '../infra/commands.ts'
import { sameName } from '../infra/text.ts'
import { markerOf, signedBody } from './gitlab-identity.ts'
import { gitlabOf } from '../deployment.ts'
import type { SourceContext } from './host.ts'
import type { ChannelLink, ChannelLinks } from './kind.ts'
import { gitlabPage } from './gitlab-trigger.ts'

const NoteSchema = z.looseObject({ id: z.number(), body: z.string().nullish(), author: z.looseObject({ username: z.string() }).nullish() })
/** True when GitLab refuses notes for good: the Issue or MR is locked (403 naming it). 404 is retried, as on GitHub. */
const gone = (error: unknown): boolean => error instanceof CliError && error.code === 403 && /locked/i.test(error.message)
const missing = (error: unknown): boolean => error instanceof CliError && error.code === 404
/** The reaction an acknowledgement leaves on the person's note, Issue or MR in place of a note: 👀, seen and taken up. */
export const ACK_EMOJI = 'eyes'
const AwardSchema = z.looseObject({ name: z.string(), user: z.looseObject({ username: z.string() }).nullish() })
/**
 * Reacts to the note or the Issue or MR an acknowledgement answers, once: true when the account's reaction is there, false
 * when the address names nothing to react to, or the note is gone, so the text goes out as a note instead.
 */
async function react(commands: Commands, login: string, item: string, address: Record<string, string>): Promise<boolean> {
  const target = /^[1-9]\d*$/.test(address.note ?? '') ? `${item}/notes/${address.note}/award_emoji`
    : address.description === 'true' ? `${item}/award_emoji` : undefined
  if (!target) return false
  const reacted = async () => (await commands.gitlabPages(AwardSchema, `${target}?per_page=100`))
    .some(award => award.name === ACK_EMOJI && sameName(award.user?.username ?? '', login))
  if (await reacted().catch((error: unknown) => { if (missing(error)) return false; throw error })) return true
  try {
    await commands.gitlab(z.unknown(), target, '-X', 'POST', '-f', `name=${ACK_EMOJI}`)
    return true
  } catch (error) {
    // GitLab refuses a second reaction of the account, and a reaction it does not allow there; a gone note takes none. The
    // text then goes out as a note, unless the reaction is there.
    if (!(error instanceof CliError && [400, 403, 404, 422].includes(error.code ?? 0))) throw error
    return reacted().catch(() => false)
  }
}
/**
 * Posts a message once per message id. An acknowledgement reacts with {@link ACK_EMOJI} to the person's note, Issue or MR and
 * posts no text. Anything else, or an acknowledgement with nothing to react to, is a note: into the address's discussion when
 * it names one (a top-level note when that discussion was deleted), else on the Issue or MR. A hidden marker in the body lets a
 * retry find a note an earlier attempt posted; under `personal` a visible signature above it says the agent wrote it, in the
 * language of the message. An address of a companion repository names it in `repo`, and its Issue or MR is read and written
 * in that repository's project.
 */
export async function sendGitlab(host: Pick<SourceContext, 'commands'>, message: OutboundMessage): Promise<'sent' | 'gone'> {
  const { kind, iid, discussion, repo } = message.channel.address
  if ((kind !== 'issue' && kind !== 'mr') || !/^[1-9]\d*$/.test(iid ?? '')) throw new Error('Missing GitLab reply target')
  const commands = host.commands.withRepo(repo || 'main')
  const gitlab = gitlabOf(commands.deployment)
  const { login } = gitlab
  const item = `${kind === 'mr' ? 'merge_requests' : 'issues'}/${iid}`
  const marker = markerOf(message.id)
  const body = `body=${signedBody(gitlab, message.id, message.text)}`
  try {
    if (message.kind === 'acknowledgement' && await react(commands, login, item, message.channel.address)) return 'sent'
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
  const page = links.gitlab?.url && project && iid ? gitlabPage(links.gitlab.url, project, isMr, iid) : ''
  return { url: address.url ?? page,
    label: address.discussion ? { zh: `GitLab ${labelName} 的讨论`, en: `Discussion on GitLab ${labelName}` } : { zh: `GitLab ${labelName}`, en: `GitLab ${labelName}` } }
}
