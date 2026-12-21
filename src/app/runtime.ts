/** Application composition root and lifecycle manager for dsh-superagent. */
import { Service, type Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-workspace'
import type {} from '@deepseek-ai/dsh-permission-presets'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-skill'
import type {} from '@deepseek-ai/dsh-subprocess'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { lockSync } from 'proper-lockfile'
import { Engine, key, latestAssignment, reasonText, ticketRepoId, type ChannelRef, type EngineForSettings, type GroupOutcome, type ReceiveResult, type Ticket, type Trigger } from '../core/index.ts'
import { allowedSender, settingsPolicy } from '../policy.ts'
import { SourceRegistry } from '../sources/registry.ts'
import { hasGitlabReactionTarget } from '../sources/gitlab-channel.ts'
import { Commands } from '../infra/commands.ts'
import { repoForTicket, type Deployment, type Machine } from '../deployment.ts'
import { forgeOf } from '../forge/index.ts'
import type { Forge, ForgeKind } from '../forge/types.ts'
import { prepareGerritWorkspace } from '../forge/gerrit-git.ts'
import { environmentOf, ticketEnvironment, type Variable } from './execution-environment.ts'
import type { SetupProblem } from '../setup.ts'
import { DshExecutor, sourceTrigger, ticketWorktreeName, workerSessionId } from '../executor/dsh.ts'
import { ticketCard } from './cards.ts'
import { MasterAssessor } from './assessment.ts'
import { KV } from '../kv.ts'
import { Store } from './store.ts'
import { evalsHealth } from './views/overview.ts'
import { TextCache } from './cache.ts'
import { Effects } from './effects.ts'
import { Prompts } from './prompts.ts'
import { registerHttp, type HttpHost } from './http.ts'
import type { LinkTarget } from './views/records.ts'
import { candidateCard, repliedTo, sourceLink, type LinkHost } from './links.ts'
import { eventNotice, followupNotice, groupEndedRelay } from './notices.ts'
import { useForgeTexts } from './context.ts'
import { HealthBoard } from '../infra/health.ts'
import { Outbox } from './outbox.ts'
import { Passes } from './passes.ts'
import { Setup } from './setup.ts'
import { feishuSettings } from '../sources/feishu.ts'
import { health, type Health, type SourceContext, type SourceHost } from '../sources/host.ts'
import { ticketForge } from './repos.ts'
import { Sessions } from './sessions.ts'
import { Settings } from './settings.ts'
import { Workspaces } from './workspaces.ts'
import { sourceContextOf, type SourceContextDeps } from './source-context.ts'
import type { ResourceHost } from './resources.ts'
import { mainTools, type MainToolsHost } from './tools/main.ts'
import { executorTools, type ExecutorToolsHost } from './tools/executor.ts'
/** The code hosts' display names in fixed notes to workers. */
const FORGE_NAMES: Readonly<Record<string, string>> = { github: 'GitHub', gitlab: 'GitLab', gerrit: 'Gerrit' }

// Source plugins interact with dsh-superagent exclusively through the `SourceHost` service interface.
declare module '@deepseek-ai/cordis' { interface Context { orchestrator: SourceHost } }
const now = (): string => new Date().toISOString()

/**
 * Composition root of dsh-superagent that connects `Store`, `Setup`, `Engine`, `SourceRegistry`, `Effects`, `Outbox`, `Passes`, `Sessions`, `Settings`, `Prompts`, `DshExecutor`, and `MasterAssessor`.
 * Exposes the `SourceHost` service on the Cordis context for source plugins and coordinates startup, setup checks, HTTP route registration, and graceful shutdown.
 * Locks the state directory before opening SQLite so concurrent processes cannot corrupt or double-migrate state.
 */
export class Runtime extends Service implements SourceHost {
  readonly store: Store
  readonly setup: Setup
  readonly prompts: Prompts
  readonly effects: Effects
  readonly sources: SourceRegistry
  readonly commands: Commands
  readonly sessions: Sessions
  readonly settings: Settings
  readonly executor: DshExecutor
  readonly assessor: MasterAssessor
  readonly outbox: Outbox
  readonly engine: Engine
  readonly passes: Passes
  readonly workspaces: Workspaces
  readonly ready: Promise<void>
  private readonly board = new HealthBoard()
  private readonly runtimeHealth = this.board.claim('runtime', { state: 'starting', detail: '' })
  /** The current main Session's id, which changes when an archived main Session is replaced. */
  get masterId(): string { return this.sessions.masterId }
  private readonly sourceLinks = new TextCache(200_000)
  private readonly stopped = new AbortController()
  private readonly disposers: (() => void)[] = []
  private releaseLock?: () => Promise<void>
  private closingFlag = false
  private stopping?: Promise<void>
  private readonly sourceDeps: SourceContextDeps
  private readonly toolHost: MainToolsHost & ExecutorToolsHost
  /** Non-zero while a main-Session tool is executing an Engine command, suppressing self-triggered domain event notices. */
  private quiet = 0
  constructor(ctx: Context, readonly machine: Machine, restart: () => void) {
    super(ctx, 'orchestrator')
    const runtime = this
    // The built-in prompts, skills and parts are the deployment's forge's.
    useForgeTexts(machine.forge)
    // Lock the state directory before opening the database so another process cannot migrate or write concurrently.
    mkdirSync(machine.stateDir, { recursive: true, mode: 0o700 })
    const compromised = (error: Error) => { this.runtimeHealth.set({ state: 'error', detail: error.message }); this.stopped.abort() }
    const release = lockSync(machine.stateDir, { stale: 30_000, onCompromised: compromised })
    this.releaseLock = async () => { release() }
    let opened: Store | undefined
    try {
      const report = (error: unknown) => { ctx.logger.warn('dsh-superagent: %s', String(error)) }
      const store = opened = this.store = new Store(join(machine.stateDir, 'orchestrator.sqlite'), report)
      const setup = this.setup = new Setup({ context: ctx, machine, lifetime: this.lifetime, restart })
      const deployed = () => setup.configured()
        ? environmentOf({ deployment: setup.deployment, sources: this.sources, settings: store.settings() }) : undefined
      const feishu = () => setup.configured() && !!setup.deployment.feishu
      const prompts = this.prompts = new Prompts(store, () => machine.promptMaxChars.get(), deployed, feishu,
        // Workers compose from their repository's forge; the main Session follows the primary forge and registers every
        // active forge's skill.
        { forges: () => setup.forges, forgeOf: ticket => setup.configured() ? ticketForge(setup.deployment, ticket, machine.forge) : machine.forge })
      const masterId = store.get(KV.runtime.masterId) ?? `orchestrator-${key(machine.stateDir)}`
      store.set(KV.runtime.masterId, masterId)
      const commands = this.commands = new Commands(() => setup.deployment, setup.commandEnvironment, this.lifetime)
      const board = this.board
      const effects = this.effects = new Effects(store, board)
      const sources = this.sources = new SourceRegistry(() => store.settings(), board, kind => {
        // Sync source member lists once startup completes when a source plugin loads dynamically.
        if (kind.policy?.sync) void this.ready?.then(() => this.settings.syncable().includes(kind.kind) ? this.settings.sync(kind.kind) : undefined)
          .catch(() => { /* sync() records its failure in health. */ })
        return () => {}
      })
      const links: LinkHost = { store, links: this.sourceLinks, commands, sources, lifetime: this.lifetime,
        repos: () => setup.configured() ? setup.deployment.repos : [] }
      const link = (trigger: Trigger, signal?: AbortSignal) => sourceLink(links, trigger, signal)
      const environment = (ticket: Ticket) => this.ticketEnvironment(ticket)
      const resources: ResourceHost = { store, pages: new TextCache(4_000_000), prompts, commands, forge: machine.forge,
        get forges() { return setup.forges }, get masterId() { return runtime.masterId }, context: ctx,
        promptVersion: id => this.sessions.promptVersion(id), mayRead: (id, revision) => this.sessions.mayRead(id, revision),
        feishuPageSize: () => feishuSettings(sources).readPageSize, sourceLink: link }
      const sessions = this.sessions = new Sessions({ context: ctx, store, prompts, effects, health: board.claim('models'), masterId,
        masterCwd: machine.stateDir, lifetime: this.lifetime,
        closing: () => this.closing(), environment,
        tools: (agent, ticket) => ticket ? executorTools(this.toolHost, ticket) : mainTools(this.toolHost, agent) })
      const policyChanged: EngineForSettings['policyChanged'] = (from, to, effects) => { this.engine.policyChanged(from, to, effects) }
      this.settings = new Settings({ store, sources, engine: { policyChanged }, health: board, context: ctx, lifetime: this.lifetime, sessions,
        sourceHost: this, setup, requestPass: () => { this.passes.request() } })
      const workspaces = this.workspaces = new Workspaces({ store, subprocess: ctx.subprocess, stateDir: machine.stateDir, lifetime: this.lifetime,
        health: board.claim('workspaces'), paused: () => this.paused(), environment: target => this.cleanupEnvironment(target),
        cleanupCommand: ticket => this.cleanupCommand(ticket) })
      this.executor = new DshExecutor({ context: ctx, get engine() { return runtime.engine }, store, effects, health: board.claim('worker'), machine,
        lifetime: this.lifetime, sessions, workspaces, closing: () => this.closing(), paused: () => this.paused(), environment, sourceLink: link,
        prepareCommand: ticket => this.prepareCommand(ticket),
        // A Gerrit ticket's workspace is cloned by the host from its local mirror, as workers hold no Gerrit credential.
        prepareBase: async (ticket, directory, _env, signal) => {
          const repo = repoForTicket(this.setup.deployment, ticket)
          if (repo.forge === 'gerrit') await prepareGerritWorkspace({ deployment: this.setup.deployment, repo, ticket, directory, signal })
        },
        repliedTo: trigger => repliedTo({ store, sources }, trigger) })
      this.assessor = new MasterAssessor({ get engine() { return runtime.engine }, commands, get deployment() { return setup.deployment }, effects,
        settings: () => store.settings(), paused: () => this.paused(), threadContext: trigger => sources.threadContext(trigger),
        deliver: (id, text) => sessions.promptMaster(id, text, 'steer'), candidateCard: candidate => candidateCard(links, candidate) })
      const outbox = this.outbox = new Outbox({ store, effects, sources, commands, paused: () => this.paused() })
      const { assessor, executor } = this
      const policy = () => settingsPolicy(store.settings(), sources)
      const engine = this.engine = new Engine({ repo: store, scope: sources, policy, assessor, executor, forgeName: FORGE_NAMES[machine.forge],
        outbox,
        // A requirement group's shared name and directory are chosen before its tickets are prepared: the group's name is
        // its primary ticket's worktree name, and its directory sits under the state directory outside the ticket root.
        prepareGroup: (group, outcome) => {
          const name = ticketWorktreeName(outcome.name ?? '', group.repos[0]!.ticketId)
          const directory = join(machine.stateDir, 'groups', name)
          mkdirSync(directory, { recursive: true, mode: 0o700 })
          return { ...group, name, directory }
        },
        prepareTicket: (ticket, outcome, context) => executor.prepare(ticket, outcome, context),
        emit: event => {
          // Notify the main Session only about domain events it did not initiate itself.
          const notice = this.quiet ? undefined : eventNotice(event, id => store.tickets.get(id))
          if (notice) sessions.notify(...notice)
          // A person's message that reached an open ticket is the ticket's; the main Session hears of it in the same transaction,
          // and of one for an ended ticket once it resumes, unless it routed the message there itself.
          const followed = !this.quiet && (event.type === 'trigger.received' || event.type === 'ticket.resumed' || event.type === 'trigger.followup')
          const followup = followed ? followupNotice(store, sources, event.data.triggerId) : undefined
          if (followup) sessions.relay(followup.id, followup.text)
          // A new ticket takes a directory, so the stale ones are looked at too.
          if (event.type === 'ticket.created') store.afterCommit(() => { workspaces.request() })
          // A requirement group ends once every ticket ended: one merged channel notice, and one relay asking for its result.
          if (event.type === 'group.ended' && setup.configured()) this.groupEnded(event.data.groupId, event.data.outcome)
          // A worker's ready report queues the completion reactions for the ticket's GitLab acknowledgements; a single ticket
          // is complete then, while a requirement group waits until every member is ready or finished.
          if (event.type === 'ticket.ready' && setup.configured()) this.completeReactions(event.data.ticketId)
          // Notify the ticket's conversations whenever it ends with its review (a pull request, a merge request, a Gerrit
          // change) merged or closed, as its own repository's forge words it. A group's tickets leave that to the group's
          // single merged notice.
          const ended = event.type === 'ticket.ended' ? store.tickets.get(event.data.ticketId) : undefined
          if (ended && !ended.groupId && setup.configured()) {
            const request = store.triggers.get(ended.origin.triggerId)?.text ?? ''
            for (const message of this.forgeForTicket(ended).review.endNotices(ended, request, setup.deployment)) outbox.send(message)
          }
          // A group member may be the last to finish by ending (for example, its merge request merging after the others
          // reported ready), so its ending event checks whether the group's acknowledgements can now be completed too.
          if (ended?.groupId && setup.configured()) this.completeReactions(ended.id)
        } })
      // Update the `evals` health entry on every pass if an evaluation failed as unavailable within the last hour.
      const evals = board.claim('evals', { state: 'ready', detail: 'No unavailable Eval in the last hour' })
      const evaluateDue = () => { engine.evaluateDue(); evals.set(evalsHealth(store)) }
      const passes = this.passes = new Passes({ engine: { receive: trigger => engine.receive(trigger), evaluateDue }, effects,
        health: this.runtimeHealth, lifetime: this.lifetime, configured: () => setup.configured(), closing: () => this.closing() })
      this.sourceDeps = { store, engine, outbox, commands, sources, get ready() { return runtime.ready },
        get deployment() { return setup.deployment }, configured: () => setup.configured(),
        get setupProblem() { return setup.problem }, get feishuProblem() { return setup.feishuProblem },
        get meegoProblem() { return setup.meegoProblem }, receive: trigger => passes.receive(trigger) }
      this.toolHost = { context: ctx, engine, store, prompts, sessions, settings: this.settings, assessor, resources, sources,
        get deployment() { return setup.deployment },
        forge: setup.forge, get forgeContext() { return runtime.context({ kind: setup.forge.source, health: [setup.forge.source] }) },
        // A worker's tools, review binding and Source context follow its repository's forge; the primary is the fallback.
        forgeFor: kind => runtime.forgeFor(kind),
        forgeContextFor: kind => runtime.context({ kind, health: [kind] }),
        requestPass: () => { passes.request() }, sendReplies: () => outbox.sent(),
        quietly: run => { this.quiet++; try { return run() } finally { this.quiet-- } } }
      this.ready = this.initialize()
    } catch (error) {
      // Release the database and state lock if initialization fails so an in-process restart can reacquire them.
      try { opened?.close() } finally { release() }
      throw error
    }
  }
  get health(): Readonly<Record<string, Health>> { return this.board.all }
  /** Aborted when dsh-superagent stops or loses its state directory lock, cancelling running reads and subprocesses. */
  get lifetime(): AbortSignal { return this.stopped.signal }
  context(kind: { kind: string; health: readonly string[] }): SourceContext { return sourceContextOf(this.sourceDeps, kind) }
  /** Resolved deployment; throws while waiting for setup (`!configured()`). */
  get deployment(): Deployment { return this.setup.deployment }
  configured(): boolean { return this.setup.configured() }
  get setupProblem(): SetupProblem | undefined { return this.setup.problem }
  /** Why the Feishu bot is unavailable even though the Feishu Source configures a CLI. */
  get feishuProblem(): SetupProblem | undefined { return this.setup.feishuProblem }
  /** Why the Meego Source's meegle is unavailable even though the Source names one. */
  get meegoProblem(): SetupProblem | undefined { return this.setup.meegoProblem }
  links(): LinkTarget {
    const resolved = this.setup.configured() ? this.setup.deployment : undefined
    // Each GitLab repository's own server address, so a chat card or notice for a repository of an additional server links there.
    const gitlabRepos = resolved ? Object.fromEntries(resolved.repos.filter(repo => repo.forge === 'gitlab').map(repo => [repo.id, repo.web])) : {}
    const links = resolved ? { repository: resolved.repository, ...(resolved.feishu ? { feishu: resolved.feishu } : {}),
      ...(resolved.gitlab ? { gitlab: { url: resolved.gitlab.url, repos: gitlabRepos } } : {}),
      ...(resolved.gerrit ? { gerrit: { url: resolved.gerrit.url } } : {}) } : {}
    return channel => this.sources.link(channel, links)
  }
  ticketEnvironment(ticket: Ticket): Variable[] {
    const trigger = sourceTrigger(this, ticket)
    const { setup: { deployment }, sources } = this
    // A requirement-group ticket's environment names its group and shared directory besides its own repository and role.
    const group = ticket.groupId ? this.store.groups.get(ticket.groupId) : undefined
    return ticketEnvironment({ deployment, sources, settings: this.store.settings(), ticket, ...trigger ? { trigger } : {}, ...group ? { group } : {} })
  }
  /**
   * The environment of a cleanup command: a ticket's execution environment, or for a directory no ticket names, the
   * deployment's with the directory's name and path and an empty ticket id; only the Executor's variables while setup waits.
   */
  private cleanupEnvironment({ ticket, name, directory }: { ticket?: Ticket; name: string; directory: string }): Record<string, string> {
    const settings = this.store.settings()
    if (!this.setup.configured()) return { DSH_SUPERAGENT_DIR: directory, DSH_SUPERAGENT_NAME: name, DSH_SUPERAGENT_TICKET: ticket?.id ?? '',
      DSH_SUPERAGENT_BLOCKED_COMMANDS: settings.executor.blockedCommands.join(' ') }
    const variables = ticket ? this.ticketEnvironment(ticket)
      : environmentOf({ deployment: this.setup.deployment, sources: this.sources, settings, ticket: { id: '', name, directory } })
    return Object.fromEntries(variables.map(variable => [variable.key, variable.value]))
  }
  /**
   * The prepare command for `ticket`. For the primary forge's repositories: the repository's own prepare command when set,
   * else the global `executor.prepare`. A repository of another forge (a Gerrit repository in a GitLab/GitHub-primary
   * deployment) runs only its own prepare command: the global one is written for the primary forge's repositories, and the
   * host prepares the Gerrit workspace from its mirror before it (`prepareBase`).
   */
  private prepareCommand(ticket: Ticket): string {
    const own = this.repoCommand(ticket, 'prepare')
    if (this.otherForge(ticket)) return own ?? ''
    return own ?? this.store.settings().executor.prepare.trim()
  }
  /**
   * The cleanup command for `ticket` (or for a directory no ticket names). A repository of another forge runs only its own
   * cleanup command, as the primary forge's global cleanup belongs to the primary forge's workspaces; a single-forge
   * deployment keeps its global cleanup, and a directory no ticket names uses the global one.
   */
  private cleanupCommand(ticket?: Ticket): string {
    const own = ticket ? this.repoCommand(ticket, 'cleanup') : undefined
    if (ticket && this.otherForge(ticket)) return own ?? ''
    return own ?? this.store.settings().executor.cleanup.trim()
  }
  /** Whether `ticket` works in a repository of a forge other than the deployment's primary forge. */
  private otherForge(ticket: Ticket): boolean {
    if (!this.setup.configured()) return false
    const repo = this.setup.deployment.repos.find(item => item.id === ticketRepoId(ticket))
    return !!repo && repo.forge !== this.machine.forge
  }
  /** The non-empty prepare or cleanup command `ticket`'s repository overrides, if any. */
  private repoCommand(ticket: Ticket, kind: 'prepare' | 'cleanup'): string | undefined {
    if (!this.setup.configured()) return undefined
    const repo = this.setup.deployment.repos.find(item => item.id === ticketRepoId(ticket))
    const command = (kind === 'prepare' ? repo?.prepare : repo?.cleanup)?.trim()
    return command || undefined
  }
  /** The forge of `kind`: the primary forge's instance for the primary, else the registered forge (`forgeOf`). */
  forgeFor(kind: ForgeKind): Forge {
    return kind === this.machine.forge ? this.setup.forge : forgeOf(kind)
  }
  /** The forge whose review rules, end notices and tools govern `ticket`: its repository's forge. */
  private forgeForTicket(ticket: Ticket): Forge {
    return this.forgeFor(ticketForge(this.setup.deployment, ticket, this.machine.forge))
  }
  /**
   * A requirement group ended: merge every ticket's review end notices into one notice per channel, and relay the
   * `group_ended` payload to the main Session so it sends the group's one result. Each group ticket's own end notice was
   * suppressed, so chat channels hear once per channel while single-ticket notifications stay as they were. Each ticket's
   * notice comes from its own repository's forge, and a group may span forges (a GitLab repository and a Gerrit one).
   */
  private groupEnded(groupId: string, outcome: GroupOutcome): void {
    const group = this.store.groups.get(groupId)
    if (!group) return
    const tickets = group.repos.flatMap(entry => { const ticket = this.store.tickets.get(entry.ticketId); return ticket ? [ticket] : [] })
    const primaryId = group.repos[0]?.ticketId ?? tickets[0]?.id
    // One notice per channel, each ticket's sentence once, in repository order.
    const merged = new Map<string, { channel: ChannelRef; texts: string[] }>()
    for (const ticket of tickets) {
      const request = this.store.triggers.get(ticket.origin.triggerId)?.text ?? ''
      for (const message of this.forgeForTicket(ticket).review.endNotices(ticket, request, this.setup.deployment)) {
        const channelKey = JSON.stringify(message.channel)
        const entry = merged.get(channelKey) ?? { channel: message.channel, texts: [] }
        if (!entry.texts.includes(message.text)) entry.texts.push(message.text)
        merged.set(channelKey, entry)
      }
    }
    for (const [channelKey, { channel, texts }] of merged) {
      this.outbox.send({ id: key('group-terminal', group.id, channelKey, outcome), channel, text: texts.join(' '), kind: 'notice',
        ...primaryId ? { ticketId: primaryId } : {} })
    }
    const relay = groupEndedRelay(this.store, group.id)
    if (relay) this.sessions.relay(relay.id, relay.text)
  }
  /**
   * Queue the completion of a ticket's GitLab acknowledgements once its work is ready: for a single ticket, when its worker
   * reports ready; for a requirement group, once every member ticket has reported ready or ended without being stopped, using
   * the primary ticket's acknowledgements, which the group owns. A completion replaces the acknowledgement's 👀 with ✅ on the
   * same note, Issue or MR; acknowledgements sent as notes, dropped ones, and other Sources' channels get none.
   */
  private completeReactions(ticketId: string): void {
    const ticket = this.store.tickets.get(ticketId)
    if (!ticket) return
    const target = ticket.groupId ? this.completedGroup(ticket.groupId) : ticket
    if (!target) return
    for (const receipt of this.store.receipts.forTicket(target.id)) {
      if (receipt.kind !== 'acknowledgement' || receipt.channel.source !== 'gitlab' || receipt.status === 'dropped') continue
      if (!hasGitlabReactionTarget(receipt.channel.address)) continue
      this.outbox.send({ id: key('done', receipt.id), channel: receipt.channel, text: '', kind: 'completion', ticketId: target.id })
    }
  }
  /**
   * The primary ticket of a requirement group whose every member has finished its work, else undefined. A member has
   * finished when its latest report is ready, or it ended as completed, merged or dropped; a member stopped by a person, or
   * one whose review closed before it reported ready, has not.
   */
  private completedGroup(groupId: string): Ticket | undefined {
    const group = this.store.groups.get(groupId)
    if (!group) return undefined
    const tickets = group.repos.flatMap(entry => { const ticket = this.store.tickets.get(entry.ticketId); return ticket ? [ticket] : [] })
    if (!tickets.length || tickets.length !== group.repos.length) return undefined
    const done = (ticket: Ticket): boolean => {
      if (ticket.ended?.outcome === 'stopped') return false
      if (latestAssignment(ticket)?.report?.state === 'ready') return true
      return ticket.ended?.outcome === 'completed' || ticket.ended?.outcome === 'merged' || ticket.ended?.outcome === 'dropped'
    }
    return tickets.every(done) ? this.store.tickets.get(group.repos[0]!.ticketId) : undefined
  }
  checkSetup(): void { this.setup.check() }
  receive(trigger: Trigger): ReceiveResult { return this.passes.receive(trigger) }
  idle(): Promise<void> { return this.passes.idle() }
  pump(): Promise<void> { return this.passes.pump() }
  sendReplies(): Promise<void> { return this.outbox.sent() }
  private closing(): boolean { return this.closingFlag }
  /** Hold evaluation, dispatch, and outbound delivery while paused or awaiting setup; sources still record incoming triggers. */
  private paused(): boolean { return !this.setup.configured() || this.store.settings().paused }
  private async initialize(): Promise<void> {
    // Register management HTTP routes before setup completes so operators can fix setup problems in the UI.
    this.disposers.push(registerHttp(this.ctx, this.httpHost()))
    if (!await this.setup.run(this.store.settings())) {
      this.runtimeHealth.set({ ...health('paused', 'setupPending'), at: now() })
      return
    }
    this.sessions.install()
    this.executor.install()
    await this.sessions.ensureMaster()
    for (const id of this.settings.syncable()) await this.settings.sync(id).catch(() => { /* sync() records its failure in health. */ })
    // If stop() was called while awaiting setup, session creation, or policy sync, do not start background loops.
    if (this.closing()) return
    this.executor.resume()
    this.passes.start()
    this.effects.start()
    this.workspaces.start()
    this.runtimeHealth.set({ state: 'ready', detail: 'Orchestrator is ready', at: now() })
  }
  private httpHost(): HttpHost {
    const runtime = this
    const { store, sources, prompts, sessions, settings, engine, executor, health, machine, ready, sourceLinks, setup, passes, workspaces } = this
    return { store, sources, prompts, sessions, settings, engine, executor, health, machine, ready, sourceLinks, workspaces,
      get masterId() { return runtime.masterId },
      get deployment() { return setup.deployment },
      get setupProblem() { return setup.problem }, get feishuProblem() { return setup.feishuProblem }, get meegoProblem() { return setup.meegoProblem },
      configured: () => setup.configured(), links: () => runtime.links(), ticketEnvironment: ticket => runtime.ticketEnvironment(ticket),
      checkSetup: () => { setup.check() }, requestPass: () => { passes.request() }, models: () => this.ctx.sessionController.modelCatalog() }
  }
  /** Idempotent stop; concurrent or repeated calls share the same shutdown promise. */
  stop(): Promise<void> { return this.stopping ??= this.shutdown() }
  private async shutdown(): Promise<void> {
    this.closingFlag = true; const passes = this.passes.stop(); this.stopped.abort()
    try {
      this.assessor.stop()
      this.workspaces.dispose()
      const ids = [this.masterId, ...this.store.tickets.list().map(ticket => workerSessionId(ticket.id))]
      const agents = ids.map(id => this.ctx.agents.get(id as SessionId)).filter((agent): agent is Agent => agent !== undefined)
      for (const agent of agents) agent.cancel({ kind: 'user' }, { keepInbox: true })
      await Promise.allSettled([passes, this.effects.drain(), this.workspaces.idle(), ...agents.map(agent => agent.whenIdle())])
      // The workers' jobs and subagents stop too: their ends would start worker turns without the tool limits released below.
      await this.executor.shutdown()
      this.executor.dispose()
      this.sessions.dispose()
      for (const dispose of this.disposers.reverse()) dispose()
      await this.ctx.sessionPersistence.flush()
    } finally {
      // Close the database before releasing the directory lock so another process cannot open the database mid-write; a compromised lock may already be released.
      this.setup.restore()
      try { this.store.close() } finally {
        const unreleased = (error: unknown) => { this.ctx.logger.warn('dsh-superagent could not release its state directory lock: %s',
          String(error)) }
        await this.releaseLock?.().catch(unreleased)
      }
    }
  }
}
