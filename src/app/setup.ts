/** Probes repository and account CLIs, configures the worker execution environment and command shims, and tracks setup readiness. */
import type { Context } from '@deepseek-ai/cordis'
import { UserError } from '../core/index.ts'
import { activeForges, resolveFeishuBot, resolveMeego, setupFields, workerProbe, type Deployment, type Machine } from '../deployment.ts'
import type { ForgeKind } from '../forge/types.ts'
import { forgeOf, resolveDeployment as resolveAll, resolveForge, resolveSourceAccounts as resolveSourceAccountsFor } from '../forge/index.ts'
import { agentVariables, applyEnvironment, verifyEnvironment, withoutDirectory, workerBin, writeEnvironment } from '../infra/environment.ts'
import type { Settings, SettingsBlock } from '../policy.ts'
import { SetupError, type SetupProblem } from '../setup.ts'

export interface SetupHost {
  readonly context: Context
  readonly machine: Machine
  readonly lifetime: AbortSignal
  restart(): void
}

const fieldsOf = (forge: ForgeKind, settings: Settings) =>
  JSON.stringify(Object.entries(setupFields(forge)).map(([id, keys]) => keys.map(key => settings.sources[id]?.config[key] ?? '')))
/** Whether a save changes a Source field that setup reads under `forge`: the forge's Source's accounts or Feishu's bot. */
export const setupChanged = (before: Settings, after: Settings, forge: ForgeKind = 'github'): boolean =>
  fieldsOf(forge, before) !== fieldsOf(forge, after)
/** The setup-read Source configurations of a deployment: its primary forge, Feishu, Meego, and an enabled/configured Gerrit connection. */
const activeFields = (machine: Machine, settings: Settings): string => {
  const primary = fieldsOf(machine.forge, settings)
  if (machine.forge === 'gerrit') return primary
  const stored = settings.sources.gerrit
  const config = stored?.config ?? {}
  const named = ['url', 'project', 'credential', 'ca'].some(key => typeof config[key] === 'string' && (config[key] as string).trim() !== '')
    || (Array.isArray(config.repos) && config.repos.length > 0)
  return JSON.stringify([primary, named ? fieldsOf('gerrit', settings) : '', named ? stored?.enabled ?? false : ''])
}
/** Whether a save changes any Source field setup reads, including an added Gerrit connection. */
export const setupChangedActive = (before: Settings, after: Settings, machine: Machine): boolean =>
  activeFields(machine, before) !== activeFields(machine, after)

/**
 * Resolves the target repository, GitHub account, and optional Feishu bot by probing CLIs, then writes and applies the isolated git and shim environment used by worker processes.
 * `Runtime` runs it at startup to gate orchestration readiness, while `Settings` uses it to validate account changes, update blocked command shims, and schedule restarts.
 */
export class Setup {
  private resolved?: Deployment
  problem?: SetupProblem
  feishuProblem?: SetupProblem
  /** Why the Meego Source's meegle cannot run; it pauses only that Source. */
  meegoProblem?: SetupProblem
  /** PATH with the worker shim directory removed so the host's own CLI calls invoke the real binaries. */
  private readonly path: string
  /** Environment variables pointing agent subprocesses at the isolated git config and command shims. */
  private readonly variables: Record<string, string | undefined>
  private restoreEnvironment?: () => void
  constructor(private readonly host: SetupHost) {
    this.path = withoutDirectory(process.env.PATH ?? '', workerBin(host.machine.stateDir))
    this.variables = agentVariables(host.machine.stateDir)
  }
  /** Host command environment with agent git variables applied and the worker shim directory excluded from PATH. */
  get commandEnvironment(): Record<string, string | undefined> { return { ...this.variables, PATH: this.path } }
  get deployment(): Deployment {
    if (!this.resolved) throw new Error(`dsh-superagent is waiting for setup: ${this.problem?.detail ?? 'setup has not run'}`)
    return this.resolved
  }
  configured(): boolean { return this.resolved !== undefined }
  /** The deployment's primary forge. */
  get forge() { return forgeOf(this.host.machine.forge) }
  /** The active forges of the resolved deployment, primary first; the primary while setup waits. */
  get forges(): ForgeKind[] { return this.resolved ? activeForges(this.resolved) : [this.host.machine.forge] }
  /** Whether a save changes any field setup reads: the primary forge, an added Gerrit connection, Feishu or Meego. */
  changed(before: Settings, after: Settings): boolean { return setupChangedActive(before, after, this.host.machine) }
  /** Resolve deployment accounts and apply the worker environment, recording `SetupError` failures in `problem`/`feishuProblem` and rethrowing unexpected errors. */
  async run(settings: Settings): Promise<boolean> {
    try { this.resolved = await this.resolve(settings); return true }
    catch (error) {
      if (!(error instanceof SetupError)) throw error
      this.problem = error.problem
      return false
    }
  }
  /** Trigger a restart to re-run setup, refusing if setup and Feishu are already healthy so running assignments are not interrupted. */
  check(): void {
    if (this.configured() && !this.feishuProblem && !this.meegoProblem) throw new UserError('setupComplete')
    this.restart()
  }
  /** Defer the restart to the next macrotask so the current HTTP or tool caller receives its response first. */
  restart(): void { setTimeout(this.host.restart, 0) }
  /** Verify account CLIs for a modified source block before saving, ignoring setup errors belonging to other blocks. */
  async checkAccounts(block: SettingsBlock, settings: Settings): Promise<void> {
    const { machine } = this.host
    const check = block === 'source:feishu' ? resolveFeishuBot(machine, settings.sources.feishu?.config, this.probe())
      : block === 'source:meego' ? resolveMeego(machine, settings.sources.meego?.config, this.probe())
      : block.startsWith('source:') ? resolveSourceAccountsFor(machine, settings, block.slice(7), this.probe())
      : resolveForge(machine, settings, this.probe())
    await check.catch((error: unknown) => { if (!(error instanceof SetupError) || error.place === block.slice(7)) throw error })
  }
  async blockCommands(blocked: readonly string[]): Promise<void> {
    if (this.resolved) await writeEnvironment(this.resolved, blocked)
  }
  restore(): void { this.restoreEnvironment?.(); this.restoreEnvironment = undefined }
  /** Probes CLIs the way worker shells run them, using `stateDir` as `cwd` since it exists even before the repository clone is valid. */
  private probe() {
    const { context, machine, lifetime } = this.host
    return workerProbe(context.subprocess, machine.stateDir, machine.stateDir, lifetime)
  }
  private async resolve(settings: Settings): Promise<Deployment> {
    const { context, machine, lifetime } = this.host
    const probe = this.probe()
    const deployment = await resolveAll(machine, settings, probe)
    const feishu = await resolveFeishuBot(machine, settings.sources.feishu?.config, probe).catch((error: unknown) => {
      if (!(error instanceof SetupError)) throw error
      this.feishuProblem = error.problem
      context.logger.warn('dsh-superagent leaves Feishu out: %s', error.message)
      return undefined
    })
    const meego = await resolveMeego(machine, settings.sources.meego?.config, probe).catch((error: unknown) => {
      if (!(error instanceof SetupError)) throw error
      this.meegoProblem = error.problem
      context.logger.warn('dsh-superagent leaves Feishu Project out: %s', error.message)
      return undefined
    })
    const resolved = { ...deployment, ...(feishu ? { feishu } : {}), ...(meego ? { meego } : {}) }
    const machineProblem = (error: unknown): never => {
      if (error instanceof SetupError) throw error
      throw new SetupError('environmentFailed', { output: error instanceof Error ? error.message : String(error) })
    }
    await writeEnvironment(resolved, settings.executor.blockedCommands).catch(machineProblem)
    this.restoreEnvironment = applyEnvironment(this.variables, machine.stateDir, this.path)
    await verifyEnvironment(resolved, context.subprocess, lifetime).catch((error: unknown) => {
      this.restore()
      machineProblem(error)
    })
    return resolved
  }
}
