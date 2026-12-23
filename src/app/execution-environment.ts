/** Execution environment variables exposed to prepare commands and documented in worker Session instructions; never contains credentials. */
import { join } from 'node:path'
import { ticketRepoId, ticketRepoRole, type RepoRole, type Ticket, type Trigger } from '../core/index.ts'
import { activeForges, repoOf, type Deployment } from '../deployment.ts'
import { FORGE_KINDS } from '../forge/types.ts'
import type { Settings } from '../policy.ts'
import type { Localized, VariableSpec } from '../sources/kind.ts'
import type { SourceRegistry } from '../sources/registry.ts'

/** Variables registered by the Executor; `ticket` entries are populated only when a ticket is present. */
export const EXECUTOR_VARIABLES: readonly (VariableSpec & { ticket?: true })[] = [
  { key: 'DSH_SUPERAGENT_DIR', ticket: true, description: { zh: '这个工单的执行目录；执行器 Session 在其中工作', en: 'This ticket\'s directory; the executor Session works in it' } },
  { key: 'DSH_SUPERAGENT_NAME', ticket: true, description: { zh: '工单的短名，也是执行目录的名字', en: 'The ticket\'s short name, also its directory\'s name' } },
  { key: 'DSH_SUPERAGENT_TICKET', ticket: true, description: { zh: '工单 id', en: 'The ticket id' } },
  { key: 'DSH_SUPERAGENT_BLOCKED_COMMANDS', description: { zh: '这个执行环境禁止调用的命令，以空格分隔；不要运行它们', en: 'Commands blocked in this execution environment, separated by spaces; never run them' } },
]
/**
 * Variables a multi-repository ticket gets: the repository it works in (`main` included, when the ticket belongs to a group)
 * and its role there. A single primary-repository ticket has none of them, so its environment is unchanged.
 */
export const REPO_VARIABLES: readonly (VariableSpec & { ticket?: true })[] = [
  { key: 'DSH_SUPERAGENT_REPO_ID', ticket: true, description: { zh: '这个工单的仓库 id；主仓库是 main', en: 'This ticket\'s repository id; the primary repository is main' } },
  { key: 'DSH_SUPERAGENT_REPO_ROLE', ticket: true, description: { zh: 'change：改这个仓库并开评审单；context：只读参考，不改也不开评审单', en: 'change: edit this repository and open its review; context: read-only reference, no changes and no review' } },
  { key: 'DSH_SUPERAGENT_REPO_PROJECT', ticket: true, description: { zh: '这个工单所属仓库的项目路径，group/name', en: 'The project path of this ticket\'s repository, group/name' } },
]
/** Variables a ticket of a requirement group gets: the group's id, short name and shared directory. */
export const GROUP_VARIABLES: readonly (VariableSpec & { ticket?: true })[] = [
  { key: 'DSH_SUPERAGENT_GROUP_ID', ticket: true, description: { zh: '需求组 id', en: 'The requirement group id' } },
  { key: 'DSH_SUPERAGENT_GROUP_NAME', ticket: true, description: { zh: '需求组短名，也是组共享目录名', en: 'The requirement group\'s short name, also its shared directory\'s name' } },
  { key: 'DSH_SUPERAGENT_GROUP_DIR', ticket: true, description: { zh: '需求组的共享目录，组内 worker 在这里约定契约、端口与进度', en: 'The requirement group\'s shared directory, where its workers agree on contracts, ports and progress' } },
]
export interface Variable { key: string; value: string; description: Localized; owner: string }
/** The ticket whose execution environment is computed: its identity, directory, repository, role and group. */
export interface EnvironmentTicket {
  id: string
  name: string
  directory: string
  /** The repository this ticket works in; absent means the primary repository `main`. */
  repoId?: string
  /** What the ticket does in its repository; absent means `change`. */
  role?: RepoRole
  /** The group the ticket belongs to, when it belongs to one. */
  group?: { id: string; name: string; directory: string }
  /** The branch the requester explicitly named for the ticket's change (Gerrit); absent means the repository target. */
  targetBranch?: string
}

export const executionRoot = (settings: Settings, stateDir: string): string => settings.executor.directory || join(stateDir, 'work')

/** Whether an enabled Source configures companion repositories, which alone need the multi-repository variables. */
function companionReposConfigured(sources: SourceRegistry, settings?: Settings): boolean {
  return sources.environments(settings).some(({ config }) => {
    const repos = (config as { repos?: unknown }).repos
    return Array.isArray(repos) && repos.length > 0
  })
}

/** Lists all declared variables grouped by owner; `enabled` is false for Sources that are currently switched off. */
export function declaredVariables(sources: SourceRegistry, settings?: Settings): { owner: string; enabled: boolean; variables: readonly VariableSpec[] }[] {
  const on = new Set(sources.environments(settings).map(item => item.kind.kind))
  const multi = companionReposConfigured(sources, settings)
  return [{ owner: 'executor', enabled: true, variables: multi ? [...EXECUTOR_VARIABLES, ...REPO_VARIABLES, ...GROUP_VARIABLES] : EXECUTOR_VARIABLES },
    ...sources.declarations().map(({ kind, variables }) => ({ owner: kind, enabled: on.has(kind), variables }))]
}

export function environmentOf(input: { deployment: Deployment; sources: SourceRegistry; settings: Settings; ticket?: EnvironmentTicket; trigger?: Trigger }): Variable[] {
  const { deployment, sources, settings, ticket, trigger } = input
  const repoId = ticket?.repoId ?? 'main'
  const role = ticket?.role ?? 'change'
  const group = ticket?.group
  // A single ticket of the primary repository keeps exactly its old variables; multi-repository tickets add theirs.
  const multi = !!ticket && (repoId !== 'main' || !!group)
  const repo = ticket ? repoOf(deployment, repoId) : undefined
  const executor: Record<string, string> = { DSH_SUPERAGENT_BLOCKED_COMMANDS: settings.executor.blockedCommands.join(' '),
    ...ticket ? { DSH_SUPERAGENT_DIR: ticket.directory, DSH_SUPERAGENT_NAME: ticket.name, DSH_SUPERAGENT_TICKET: ticket.id } : {},
    ...multi ? { DSH_SUPERAGENT_REPO_ID: repo!.id, DSH_SUPERAGENT_REPO_ROLE: role, DSH_SUPERAGENT_REPO_PROJECT: repo!.project } : {},
    ...group ? { DSH_SUPERAGENT_GROUP_ID: group.id, DSH_SUPERAGENT_GROUP_NAME: group.name, DSH_SUPERAGENT_GROUP_DIR: group.directory } : {} }
  const specs = [...EXECUTOR_VARIABLES, ...multi ? REPO_VARIABLES : [], ...group ? GROUP_VARIABLES : []]
  const result: Variable[] = specs.filter(spec => !spec.ticket || ticket).map(spec => ({ key: spec.key, value: executor[spec.key] ?? '', description: spec.description, owner: 'executor' }))
  for (const { kind, environment, config } of sources.environments(settings)) {
    const values = environment.values({ deployment, config, ...trigger ? { trigger } : {},
      ...ticket ? { repo: repo!, ticket: { repoId: repo!.id, role: role as RepoRole, name: ticket.name,
        ...group ? { groupId: group.id, groupName: group.name } : {}, ...ticket.targetBranch ? { targetBranch: ticket.targetBranch } : {} } } : {} })
    // A forge Source's variables are that forge's: they are emitted for tickets of its own repositories, and for the
    // deployment-wide environment only for the primary forge, so GitLab values never leak into a Gerrit ticket or the reverse.
    const forgeKind = (FORGE_KINDS as readonly string[]).includes(kind.kind)
    const visible = !forgeKind || (ticket ? repo?.forge === kind.kind : activeForges(deployment)[0] === kind.kind)
    for (const spec of environment.variables) result.push({ key: spec.key, value: visible ? values[spec.key] ?? '' : '', description: spec.description, owner: kind.kind })
  }
  return result
}

/**
 * Combines a ticket's fixed directory, name, repository, role and origin trigger with the deployment's current settings; a
 * group ticket's `group` gives its `DSH_SUPERAGENT_GROUP_NAME` and `DSH_SUPERAGENT_GROUP_DIR`.
 */
export function ticketEnvironment(input: { deployment: Deployment; sources: SourceRegistry; settings: Settings; ticket: Ticket; trigger?: Trigger;
  group?: { id: string; name: string; directory: string } }) {
  const { ticket, trigger, group, ...rest } = input
  const values: EnvironmentTicket = { id: ticket.id, name: ticket.execution?.name ?? '', directory: ticket.execution?.directory ?? '',
    repoId: ticketRepoId(ticket), role: ticketRepoRole(ticket),
    ...ticket.execution?.targetBranch ? { targetBranch: ticket.execution.targetBranch } : {},
    ...ticket.groupId ? { group: group ?? { id: ticket.groupId, name: '', directory: '' } } : {} }
  return environmentOf({ ...rest, ticket: values, ...trigger ? { trigger } : {} })
}
export function environmentLines(variables: Variable[]): string {
  return variables.map(variable => `- ${variable.key} = ${JSON.stringify(variable.value)}: ${variable.description.en}.`).join('\n')
}
