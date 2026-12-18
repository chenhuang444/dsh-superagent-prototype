/**
 * The forges a deployment may select, by kind. The GitHub forge is built in; the GitLab and Gerrit forges add themselves when
 * their modules load, which the main plugin entry imports. Generic code reaches a repository's forge through `forgeOf`.
 */
import { SetupError } from '../setup.ts'
import { connectionsOf, type Deployment, type Machine, type Probe } from '../deployment.ts'
import type { Settings } from '../policy.ts'
import { githubForge } from './github.ts'
import type { Forge, ForgeKind } from './types.ts'

const FORGES: Partial<Record<ForgeKind, Forge>> = { github: githubForge }
/** Adds a forge; a kind registered twice keeps the latest. */
export function registerForge(forge: Forge): void { FORGES[forge.kind] = forge }
/** The forge of `kind`. @throws when no module registered it */
export function forgeOf(kind: ForgeKind): Forge {
  const forge = FORGES[kind]
  if (!forge) throw new Error(`dsh-superagent has no ${kind} forge`)
  return forge
}
/**
 * Resolves the deployment of `machine.forge` from its Source's configuration (`settings.sources[forge]`); no other Source's
 * accounts are read. @throws SetupError
 */
export function resolveForge(machine: Machine, settings: Settings, probe: Probe, path = process.env.PATH ?? '') {
  const forge = forgeOf(machine.forge)
  return forge.resolve(machine, settings.sources[forge.source]?.config, probe, path, true)
}
/** True when the Gerrit Source is enabled and names any configuration, so a GitLab/GitHub-primary deployment adds it. */
export function gerritConfigured(settings: Settings): boolean {
  const stored = settings.sources.gerrit
  if (!stored?.enabled) return false
  const config = stored.config ?? {}
  return ['url', 'project', 'credential', 'ca'].some(key => typeof config[key] === 'string' && (config[key] as string).trim() !== '')
    || (Array.isArray(config.repos) && config.repos.length > 0)
}
/** The extra Gerrit deployment of a non-Gerrit-primary deployment, or undefined when its Source is not enabled and configured. */
async function resolveExtraGerrit(machine: Machine, settings: Settings, probe: Probe, path: string): Promise<Deployment | undefined> {
  if (machine.forge === 'gerrit' || !gerritConfigured(settings)) return undefined
  // Loaded lazily so the forge registry has no import cycle; the main entry also imports it to register the forge.
  const { gerritForge } = await import('./gerrit.ts')
  return gerritForge.resolve(machine, settings.sources.gerrit?.config, probe, path, false)
}
/** Whether `forge` is the primary forge or the extra Gerrit connection of this deployment. */
const hasForge = (machine: Machine, forge: ForgeKind): boolean => machine.forge === forge || forge === 'gerrit'
/**
 * Resolves the whole deployment: the primary forge, then an enabled and configured Gerrit Source as an additional connection
 * when the primary forge is GitLab or GitHub (the first version's mixed deployment). @throws SetupError
 */
export async function resolveDeployment(machine: Machine, settings: Settings, probe: Probe, path = process.env.PATH ?? ''): Promise<Deployment> {
  const primary = await resolveForge(machine, settings, probe, path)
  const extra = await resolveExtraGerrit(machine, settings, probe, path)
  if (!extra) return primary
  const repos = [...primary.repos, ...extra.repos]
  const ids = new Set<string>()
  for (const repo of repos) {
    if (ids.has(repo.id)) throw new SetupError('gerritRepoDuplicateId', { repo: repo.id })
    ids.add(repo.id)
  }
  const connections = [...connectionsOf(primary), ...connectionsOf(extra).filter(item => !connectionsOf(primary).some(base => base.id === item.id))]
  return { ...primary, repos, gerrit: extra.gerrit, connections, forges: [...new Set([...primary.forges ?? [primary.account.kind], ...extra.forges ?? ['gerrit']])] }
}
/**
 * Resolves the account of the Source block being edited, so `checkAccounts` validates that block alone: Feishu and Meego are
 * resolved elsewhere; the primary forge's Source resolves the primary; the Gerrit Source resolves the extra Gerrit connection
 * when the primary is another forge. @throws SetupError
 */
export function resolveSourceAccounts(machine: Machine, settings: Settings, source: string, probe: Probe, path = process.env.PATH ?? ''): Promise<Deployment> {
  if (source === 'gerrit' && machine.forge !== 'gerrit') {
    return import('./gerrit.ts').then(({ gerritForge }) => gerritForge.resolve(machine, settings.sources.gerrit?.config, probe, path, false))
  }
  if (source === machine.forge) return resolveForge(machine, settings, probe, path)
  if (!hasForge(machine, source as ForgeKind)) return resolveForge(machine, settings, probe, path)
  return resolveForge(machine, settings, probe, path)
}
export type { Forge, ForgeAccount, ForgeKind } from './types.ts'
