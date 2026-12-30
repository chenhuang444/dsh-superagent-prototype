/**
 * Application-layer end-to-end tests of multi-repository requirement groups on a GitLab deployment with companion `web`:
 * group creation, per-ticket directories and environments, the worker group prompt, peer messages and ending events,
 * the group-level end relay, one merged chat notice, the one group result, repository-scoped reports and context roles.
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import { Runtime } from '../src/app/runtime.ts'
import { Store } from '../src/app/store.ts'
import { SettingsSchema } from '../src/policy.ts'
import { Commands } from '../src/infra/commands.ts'
import { credentialHelper, workerGitConfig } from '../src/infra/environment.ts'
import { feishuKind } from '../src/sources/feishu.ts'
import { gitlabKind } from '../src/sources/gitlab.ts'
import { gitlabChannel } from '../src/sources/gitlab-trigger.ts'
import { DONE_EMOJI } from '../src/sources/gitlab-channel.ts'
import '../src/forge/gitlab.ts'
import { key, type Trigger } from '../src/core/index.ts'
import { testMachine } from './fixtures/deployment.ts'
import { CHAT, MEMBER, feishu } from './fixtures/host.ts'

const WEB_PROJECT = 'https://gitlab.example.com/acme/web'
const MAIN_PROJECT = 'https://gitlab.example.com/acme/widgets'
/** A GitLab MR of `projectId` opened by the agent from `branch`, as `merge_requests/<iid>` returns it. */
const agentMr = (projectId: number, project: string, iid: number, branch: string, overrides: Record<string, unknown> = {}) => ({
  iid, title: `Fix ${iid}`, description: 'Agent change.', state: 'opened', web_url: `https://gitlab.example.com/${project}/-/merge_requests/${iid}`,
  author: { username: 'agent-bot' }, created_at: '2026-09-09T00:00:00Z', updated_at: '2026-09-09T00:00:00Z',
  source_branch: branch, target_branch: 'main', source_project_id: projectId, target_project_id: projectId, sha: 'abc1234', merged_at: null,
  closed_at: null, merge_when_pipeline_succeeds: false, draft: false, head_pipeline: null, ...overrides,
})
/** A GitLab MR Trigger in repository `repo`; the primary repository's channel carries no repo fields. */
const mrTrigger = (repo: 'main' | 'web', iid: number,
  fields: { addressed?: 'mention'; text?: string; react?: { note: string } | { description: 'true' } | Record<string, never> } = {}): Trigger => {
  const project = repo === 'web' ? 'acme/web' : 'acme/widgets'
  const thread = repo === 'web' ? `web:mr:${iid}` : `mr:${iid}`
  const url = `https://gitlab.example.com/${project}/-/merge_requests/${iid}`
  return { id: key('gitlab-mr', thread), source: 'gitlab', threads: [{ source: 'gitlab', id: thread }], actor: { source: 'gitlab', id: 'alice' }, human: true,
    at: '2026-09-09T00:00:03Z', text: fields.text ?? '请把登录页和接口一起改一下', url,
    channel: gitlabChannel(true, iid, undefined, url, fields.react ?? {}, repo === 'web' ? { id: 'web', project } : undefined),
    ...fields.addressed ? { addressed: fields.addressed } : {},
    meta: { iid, isMr: true, kind: 'mr', ...repo === 'web' ? { repoId: 'web' } : {} } }
}

type RegisteredTool = { name: string; execute: (args: unknown, execution: { signal: AbortSignal }) => Promise<unknown> }
type Section = { name: string; text: (context: { signal?: AbortSignal }) => string }
interface FakeAgent {
  id: string; status: string; inbox: { nextTurn: UserMessage[]; nextStep: UserMessage[] }
  followup: ReturnType<typeof vi.fn>; steer: ReturnType<typeof vi.fn>; inject: ReturnType<typeof vi.fn>; cancel: ReturnType<typeof vi.fn>
}

interface RuntimeOptions {
  /** The global executor prepare and cleanup commands, and companion `web`'s own overrides. */
  globalPrepare?: string; globalCleanup?: string; webPrepare?: string; webCleanup?: string
}
/**
 * A Runtime on a GitLab deployment with companions `web` and `proto` and a Feishu bot, over a fake DSH host that records
 * registered tools, prompt sections, delivered messages and injected notices, with fake `glab` API answers set per test.
 * Prepare and cleanup commands run in a real shell, so their environment and effects can be observed.
 */
async function startGitlabRuntime(options: RuntimeOptions = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'groups-app-'))
  const AGENT = join(directory, 'agent-glab'), BOT = join(directory, 'lark-bot')
  for (const cli of [AGENT, BOT]) writeFileSync(cli, '#!/bin/sh\n', { mode: 0o755 })
  /** GitLab API answers by path (`projects/<id>/<path>`), mutable by each test; an unset item is 404, other writes succeed. */
  const routes = new Map<string, unknown>()
  const gitlabCalls: string[] = []
  vi.spyOn(Commands.prototype, 'run').mockImplementation(async (program, args) => {
    if (program !== AGENT) throw new Error(`Unexpected command ${program} ${args.join(' ')}`)
    const endpoint = args[args.indexOf('--hostname') + 2] ?? ''
    const [path = '', query = ''] = endpoint.split('?')
    gitlabCalls.push(`${path}${query ? `?${query}` : ''}`)
    const paginated = args.includes('--paginate')
    const route = routes.get(path)
    if (route === undefined) {
      if (!paginated && /(?:merge_requests|issues)\/\d+$/.test(path)) throw new Error('glab: 404 Not Found (HTTP 404)')
      return paginated ? '' : '{}'
    }
    const value = typeof route === 'function' ? (route as (args: string[]) => unknown)(args) : route
    if (value instanceof Error) throw value
    if (typeof value === 'string') return value
    return paginated ? (value as unknown[]).map(item => JSON.stringify(item)).join('\n') + '\n' : JSON.stringify(value)
  })
  vi.spyOn(Commands.prototype, 'git').mockResolvedValue('')
  vi.spyOn(Commands.prototype, 'lark').mockResolvedValue({ users: [{ member_id: MEMBER, name: 'Alice' }], has_more: false })
  const project = (id: number, path: string) => ({ id, path_with_namespace: path, default_branch: 'main',
    permissions: { project_access: { access_level: 30 }, group_access: null } })
  const gitlabUser = { id: 7, username: 'agent-bot', email: 'agent-bot@example.com', commit_email: 'agent-bot@example.com', public_email: null }
  // Setup probes run through subprocess; git config checks are answered as the forge's verification expects.
  const answers: Record<string, string> = {
    [`${AGENT} api --hostname gitlab.example.com user`]: JSON.stringify(gitlabUser),
    [`${AGENT} api --hostname gitlab.example.com projects/acme%2Fwidgets`]: JSON.stringify(project(42, 'acme/widgets')),
    [`${AGENT} api --hostname gitlab.example.com projects/acme%2Fweb`]: JSON.stringify(project(43, 'acme/web')),
    [`${AGENT} api --hostname gitlab.example.com projects/acme%2Fproto`]: JSON.stringify(project(44, 'acme/proto')),
    [`${BOT} auth status`]: JSON.stringify({ appId: 'cli_bot', brand: 'feishu', identities: { bot: { status: 'ready' } } }),
    [`${BOT} config strict-mode`]: 'strict-mode: bot (source: profile)',
    [`${BOT} api GET /open-apis/bot/v3/info --as bot --format ndjson`]: '{"bot":{"open_id":"ou_bot"},"code":0,"msg":"ok"}',
    [`git config -z --show-origin --get-all credential.https://gitlab.example.com.helper`]: `file:${workerGitConfig(directory)}\0${credentialHelper(AGENT)}\0`,
    ['git config -z --show-scope --get-regexp ^(credential\\..*|http\\..*extraheader)$']:
      `global\0credential.helper\n\0global\0credential.https://gitlab.example.com.helper\n${credentialHelper(AGENT)}\0`,
  }
  const subprocess = { spawn: vi.fn((spec: { argv: readonly string[]; cwd?: string; env?: Record<string, string> }) => {
    const argv = [...spec.argv]
    while (argv[0] === 'env' || /^[A-Z_]+=/.test(argv[0] ?? '')) argv.shift()
    const reader = (text: string) => ({ readFrom: () => ({ text, nextOffset: text.length, lossy: false }) })
    // A prepare or cleanup command (`sh -c`) really runs, with the environment the Executor or Workspaces passed it.
    if (argv[0] === 'sh' && argv[1] === '-c') {
      const child = spawn(argv[0], argv.slice(1), { cwd: spec.cwd, env: { ...process.env, ...spec.env } })
      const output = { stdout: '', stderr: '' }
      child.stdout.on('data', chunk => { output.stdout += String(chunk) })
      child.stderr.on('data', chunk => { output.stderr += String(chunk) })
      const readerOf = (name: 'stdout' | 'stderr') => ({ readFrom: () => ({ text: output[name], nextOffset: 0, lossy: false }) })
      return { done: new Promise(resolve => child.on('close', code => resolve({ exitCode: code, signal: null }))),
        collected: { stdout: readerOf('stdout'), stderr: readerOf('stderr') } }
    }
    const answer = answers[argv.join(' ')] ?? ''
    return { done: Promise.resolve({ exitCode: 0, signal: null }), collected: { stdout: reader(answer), stderr: reader('') } }
  }) }
  const agents = new Map<string, FakeAgent>()
  const tools = new Map<string, Map<string, RegisteredTool>>()
  const sections = new Map<string, Section>()
  const deliveries = vi.fn<(request: { sessionId: string; mode: 'queue' | 'steer'; id: string; text: string }) => void>()
  const injections = new Map<string, Record<string, unknown>[]>()
  const resolveDefault = async (id: string) => agents.has(id) ? { agent: agents.get(id) } : { error: { code: 'session/not-found' } }
  const controller = {
    create: vi.fn(async ({ sessionId, workspaceId }: { sessionId: string; workspaceId?: string }) => {
      if (agents.has(sessionId)) return
      const agentCtx = new Context()
      const sessionTools = new Map<string, RegisteredTool>()
      tools.set(sessionId, sessionTools)
      const register = (tool: RegisteredTool) => { sessionTools.set(tool.name, tool); return () => sessionTools.delete(tool.name) }
      agentCtx.reflect.provide('tools', { register, get: () => undefined, restrict: vi.fn(() => () => {}), guard: vi.fn(() => () => {}) })
      agentCtx.reflect.provide('skills', { register: () => () => {} })
      agentCtx.reflect.provide('systemPrompt', { section: (spec: Section) => { sections.set(sessionId, spec); return () => {} } })
      const inbox = { nextTurn: [] as UserMessage[], nextStep: [] as UserMessage[],
        remove: (id: string) => [inbox.nextTurn, inbox.nextStep].some(list => {
          const at = list.findIndex(message => message.id === id); if (at >= 0) list.splice(at, 1); return at >= 0
        }) }
      const textOf = (message: UserMessage) => message.content.map(block => block.type === 'text' ? block.text : '').join('')
      const deliver = (mode: 'queue' | 'steer') => vi.fn((message: UserMessage) => {
        inbox[mode === 'queue' ? 'nextTurn' : 'nextStep'].push(message)
        deliveries({ sessionId, mode, id: message.id, text: textOf(message) })
        const agent = agents.get(sessionId)!
        if (agent.status !== 'idle') return
        agent.status = 'running'
        ctx.emit('agent/status', { agent, status: 'running' } as never)
      })
      const inject = vi.fn((message: UserMessage) => {
        let value: Record<string, unknown>
        try { value = JSON.parse(textOf(message)) as Record<string, unknown> } catch { value = { text: textOf(message) } }
        injections.set(sessionId, [...injections.get(sessionId) ?? [], value])
      })
      let status = 'idle'
      const idle: (() => void)[] = []
      const cancel = vi.fn((_cause: unknown, options?: { keepInbox?: boolean }) => {
        if (!options?.keepInbox) { inbox.nextTurn.length = 0; inbox.nextStep.length = 0 }
        if (status === 'idle') return
        queueMicrotask(() => {
          const agent = agents.get(sessionId)!
          if (agent.status === 'idle') return
          agent.status = 'idle'
          ctx.emit('agent/status', { agent, status: 'idle' } as never)
        })
      })
      agents.set(sessionId, { id: sessionId, ctx: agentCtx, inbox, followup: deliver('queue'), steer: deliver('steer'), inject, session: {
        id: sessionId, snapshotEvents: () => [], requestHeader: () => undefined, append: vi.fn() }, cancel, model: { select: vi.fn() },
      get status() { return status }, set status(next: string) { status = next; if (next === 'idle') for (const wake of idle.splice(0)) wake() },
      whenIdle: () => status === 'idle' ? Promise.resolve() : new Promise<void>(resolve => { idle.push(resolve) }) } as never)
    }),
    selectModel: vi.fn(async () => {}), resolveAgent: vi.fn(resolveDefault), rename: vi.fn(async () => {}),
    prompt: vi.fn(() => { throw new Error('Plugin delivery must not use user RPC') }),
  }
  const persistence = { flush: vi.fn(async () => {}), open: vi.fn(async () => ({
    read: async () => ({ events: [] }), [Symbol.asyncDispose]: async () => {} })) }
  const ctx = new Context()
  const services = { agents, llm: { resolveCallConfig: vi.fn(async (value: unknown) => value) }, sessionController: controller,
    sessionPersistence: persistence, workspaceRegistry: { create: async (cwd: string) => ({ id: cwd }), archivedSessionIds: [] as string[] },
    permissionPresets: { set: () => {} }, subprocess, webServer: { host: '127.0.0.1', port: 3082, register: () => () => {} } }
  for (const [name, service] of Object.entries(services)) ctx.reflect.provide(name, service)
  const webRepo = { id: 'web', project: 'acme/web', description: 'Frontend web app',
    ...options.webPrepare !== undefined ? { prepare: options.webPrepare } : {}, ...options.webCleanup !== undefined ? { cleanup: options.webCleanup } : {} }
  const gitlab = { enabled: true, config: { url: 'https://gitlab.example.com', project: 'acme/widgets', cli: AGENT, identity: 'dedicated', trigger: 'agent',
    repos: [webRepo, { id: 'proto', project: 'acme/proto', description: 'Protobuf API contract' }],
    observeIssues: true, observeMergeRequests: true, observeComments: true } }
  const seeded = new Store(join(directory, 'orchestrator.sqlite'))
  seeded.saveSettings(SettingsSchema.parse({ ...seeded.settings(), sources: { gitlab, feishu: { enabled: true, config: { cli: BOT } } } }))
  seeded.close()
  const runtime = new Runtime(ctx, testMachine({ stateDir: directory, forge: 'gitlab' }), vi.fn())
  await runtime.ready
  runtime.sources.register(feishuKind); runtime.sources.register(gitlabKind)
  const settings = runtime.store.settings()
  runtime.store.saveSettings({ ...settings, eval: { ...settings.eval, mode: 'auto' },
    executor: { ...settings.executor, ...options.globalPrepare !== undefined ? { prepare: options.globalPrepare } : {},
      ...options.globalCleanup !== undefined ? { cleanup: options.globalCleanup } : {} },
    policy: { ...settings.policy, sources: { feishu: { allowed: [{ id: MEMBER, name: 'Alice' }], syncChat: CHAT }, gitlab: { allowed: [{ id: 'alice' }] } } },
    sources: { ...settings.sources, gitlab, feishu: { enabled: true, config: { cli: BOT, chats: [{ chatId: CHAT, listen: 'all' }], directMessages: true } } } })
  deliveries.mockClear()

  /** Messages delivered to `sessionId` (relays, worker prompts, peer messages). */
  const delivered = (sessionId: string) => deliveries.mock.calls.map(([call]) => call).filter(call => call.sessionId === sessionId)
  /** Parsed JSON payloads delivered to `sessionId`, or `{ text }` for plain-text messages. */
  const relays = (sessionId: string) => delivered(sessionId).map(call => {
    try { return JSON.parse(call.text) as Record<string, unknown> } catch { return { text: call.text } }
  })
  /** Notices injected into `sessionId`. */
  const noticesOf = (sessionId: string) => injections.get(sessionId) ?? []
  const runTool = async (sessionId: string, name: string, args: unknown) => {
    const tool = tools.get(sessionId)?.get(name)
    if (!tool) throw new Error(`Tool ${name} is not registered for ${sessionId}`)
    return await tool.execute(args, { signal: new AbortController().signal }) as Record<string, unknown>
  }
  async function route(item: Record<string, unknown>) {
    const { results } = await runTool(runtime.masterId, 'orchestrator_route', { decisions: [item] }) as { results: Record<string, unknown>[] }
    if (results[0]!.refused) throw new Error(String(results[0]!.refused))
    return results[0]!
  }
  const envOf = (ticketId: string) => Object.fromEntries(runtime.ticketEnvironment(runtime.store.tickets.get(ticketId)!).map(variable => [variable.key, variable.value]))
  const promptOf = (sessionId: string) => sections.get(sessionId)!.text({})
  async function stop() { await runtime.stop(); vi.restoreAllMocks(); rmSync(directory, { recursive: true, force: true }) }
  return { runtime, ctx, directory, agents, tools, sections, deliveries, injections, routes, gitlabCalls, delivered, relays, noticesOf, runTool, route, envOf, promptOf, stop }
}
type Host = Awaited<ReturnType<typeof startGitlabRuntime>>
interface TrackedAward { id: number; name: string; user: { username: string } }
/**
 * Answers GitLab award emoji requests under `endpoint` (a project path) for the agent account, tracking the reactions it
 * holds: a POST adds one, a DELETE under `<endpoint>/<id>` removes it, and a paginated GET lists them.
 */
function trackAwards(h: Host, endpoint: string): TrackedAward[] {
  const awards: TrackedAward[] = []
  let next = 1
  h.routes.set(endpoint, (args: string[]) => {
    if (!args.includes('POST')) return awards
    const name = args[args.indexOf('-f') + 1]?.slice('name='.length) ?? ''
    const award = { id: next++, name, user: { username: 'agent-bot' } }
    awards.push(award)
    return award
  })
  for (let id = 1; id <= 10; id++) {
    h.routes.set(`${endpoint}/${id}`, (args: string[]) => {
      if (args.includes('DELETE')) {
        const at = awards.findIndex(item => item.id === id)
        if (at >= 0) awards.splice(at, 1)
      }
      return {}
    })
  }
  return awards
}

let h: Host
beforeEach(async () => { h = await startGitlabRuntime() })
afterEach(async () => { await h?.stop(); vi.restoreAllMocks() })

describe('a Feishu request over two repositories', () => {
  it('creates a group with two tickets, directories, environments and group prompts; peers message, end and deliver one result', async () => {
    const trigger = feishu('1', '@bot 把登录页改一下，接口也一起改')
    h.runtime.receive(trigger); await h.runtime.idle()
    const routed = await h.route({ kind: 'accept', trigger_id: trigger.id, title: '修复登录并调整接口', worktree_name: 'fix-login',
      acknowledgement: '收到，修复登录页并调整接口。', repos: [{ repo_id: 'web', role: 'change' }, { repo_id: 'main', role: 'change' }] })
    await h.runtime.idle()
    // The answer names the primary ticket, the group card, and every ticket id.
    const web = routed.ticket as Record<string, unknown>
    const groupCard = routed.group as Record<string, unknown>
    expect(web).toMatchObject({ repo_id: 'web', repo_role: 'change', state: 'working/queued' })
    expect(web).not.toHaveProperty('primary')
    expect(routed.ticket_ids).toEqual(groupCard.repositories instanceof Array ? groupCard.repositories.map((entry: { ticket_id: string }) => entry.ticket_id) : [])
    expect(groupCard).toMatchObject({ name: expect.stringMatching(/^fix-login-[0-9a-f]{12}$/), directory: expect.stringContaining('/groups/') })
    const repos = groupCard.repositories as { repo_id: string; role: string; ticket_id: string; title: string; state: string; primary: boolean; read: string }[]
    expect(repos.map(entry => [entry.repo_id, entry.role, entry.primary])).toEqual([['web', 'change', true], ['main', 'change', false]])
    expect(groupCard).not.toHaveProperty('ended')
    const [webId, mainId] = repos.map(entry => entry.ticket_id) as [string, string]
    const [webTicket, mainTicket] = [h.runtime.store.tickets.get(webId)!, h.runtime.store.tickets.get(mainId)!]
    const group = h.runtime.store.groups.get(webTicket.groupId!)!
    // The group's shared directory exists outside the ticket directories; the primary ticket is named after the group.
    expect(group.directory).toBe(join(h.directory, 'groups', group.name))
    expect(existsSync(group.directory)).toBe(true)
    expect(webTicket.execution?.name).toBe(group.name)
    expect(webTicket.execution?.directory).toBe(join(h.directory, 'work', group.name))
    expect(mainTicket.execution?.name).toBe(`fix-login-${mainId.slice(0, 12)}`)
    expect(existsSync(webTicket.execution!.directory)).toBe(true)
    expect(existsSync(mainTicket.execution!.directory)).toBe(true)
    // Both workers run, in their own repository and role, with the group's variables.
    expect(h.agents.has(`worker-${webId}`)).toBe(true)
    expect(h.agents.has(`worker-${mainId}`)).toBe(true)
    expect(h.envOf(webId)).toMatchObject({ DSH_SUPERAGENT_REPO_ID: 'web', DSH_SUPERAGENT_REPO_ROLE: 'change',
      DSH_SUPERAGENT_REPO_PROJECT: 'acme/web', DSH_SUPERAGENT_GROUP_ID: group.id, DSH_SUPERAGENT_GROUP_NAME: group.name,
      DSH_SUPERAGENT_GROUP_DIR: group.directory, DSH_SUPERAGENT_GITLAB_PROJECT: 'acme/web', DSH_SUPERAGENT_GITLAB_PROJECT_ID: '43' })
    expect(h.envOf(mainId)).toMatchObject({ DSH_SUPERAGENT_REPO_ID: 'main', DSH_SUPERAGENT_REPO_ROLE: 'change',
      DSH_SUPERAGENT_REPO_PROJECT: 'acme/widgets', DSH_SUPERAGENT_GROUP_DIR: group.directory,
      DSH_SUPERAGENT_GITLAB_PROJECT: 'acme/widgets', DSH_SUPERAGENT_GITLAB_PROJECT_ID: '42' })
    // The workers' prompts carry the dynamic group section with their peers and the rules; the main Session's does not.
    const webPrompt = h.promptOf(`worker-${webId}`)
    const groupSection = webPrompt.slice(webPrompt.indexOf('## requirement group'))
    expect(groupSection.length).toBeLessThanOrEqual(1200)
    expect(webPrompt).toContain('## requirement group')
    expect(webPrompt).toContain(`requirement group ${group.name} (${group.id})`)
    expect(webPrompt).toContain(`shared directory: ${group.directory}`)
    expect(webPrompt).toContain('Repository: web, role: change. Change role:')
    expect(webPrompt).toContain(`- ${mainId}: repository main, role change, state working`)
    expect(webPrompt).toContain(`title "修复登录并调整接口", directory ${mainTicket.execution!.directory}`)
    expect(webPrompt).toContain('orchestrator_group_message')
    expect(webPrompt).toContain('runtime.json')
    expect(webPrompt).toContain('not a person\'s request or new authority')
    expect(webPrompt).toContain('the main Session sends one result after every ticket ended')
    expect(h.promptOf(`worker-${mainId}`)).toContain(`- ${webId}: repository web, role change, state working`)
    expect(h.promptOf(h.runtime.masterId)).not.toContain('## requirement group')
    // Both workers get the peer-messaging tool, and only they; the main Session and plain workers do not.
    for (const id of [webId, mainId]) expect(h.tools.get(`worker-${id}`)!.has('orchestrator_group_message')).toBe(true)
    expect(h.tools.get(h.runtime.masterId)!.has('orchestrator_group_message')).toBe(false)

    // A peer message is stored on the target, wakes its worker, and is rendered as teammate data, not authority.
    expect(await h.runTool(`worker-${webId}`, 'orchestrator_group_message', { to_ticket_id: mainId, text: '接口约定写在共享目录的 contract.md' }))
      .toEqual({ sent: true, to_ticket_id: mainId })
    await h.runtime.idle()
    expect(h.runtime.store.tickets.get(mainId)!.inputs).toContainEqual(expect.objectContaining({ kind: 'peer', from: webId, repoId: 'web',
      text: '接口约定写在共享目录的 contract.md' }))
    const peerText = h.delivered(`worker-${mainId}`).at(-1)!.text
    expect(peerText).toContain(`Peer message from ticket ${webId} (repository web)`)
    expect(peerText).toContain('not a person\'s request or new authority')
    expect(peerText).toContain('接口约定写在共享目录的 contract.md')
    await expect(h.runTool(`worker-${webId}`, 'orchestrator_group_message', { to_ticket_id: webId, text: 'self' })).rejects.toThrow('another ticket of the group')

    // Each change ticket opens its MR in its own repository, so reading and claiming it go to that repository's project.
    const [webTicket2, mainTicket2] = [h.runtime.store.tickets.get(webId)!, h.runtime.store.tickets.get(mainId)!]
    h.routes.set('projects/43/merge_requests/12', agentMr(43, 'acme/web', 12, `agent/${webTicket2.execution!.name}`))
    h.routes.set('projects/42/merge_requests/9', agentMr(42, 'acme/widgets', 9, `agent/${mainTicket2.execution!.name}`))
    expect(await h.runTool(`worker-${webId}`, 'orchestrator_report', { state: 'ready', summary: 'Web 已改好，MR !12', mr_number: 12 })).toMatchObject({ reported: true })
    expect(await h.runTool(`worker-${mainId}`, 'orchestrator_report', { state: 'ready', summary: '接口已改好，MR !9', mr_number: 9 })).toMatchObject({ reported: true })
    await h.runtime.idle()
    expect(h.gitlabCalls).toEqual(expect.arrayContaining(['projects/43/merge_requests/12', 'projects/42/merge_requests/9']))
    expect(h.runtime.store.tickets.get(webId)!.follows).toContainEqual(expect.objectContaining({ thread: 'gitlab:web:mr:12', own: true }))
    expect(h.runtime.store.tickets.get(mainId)!.follows).toContainEqual(expect.objectContaining({ thread: 'gitlab:mr:9', own: true }))
    // The group does not end while tickets wait on their MRs; no group relay or end notice goes out.
    expect(h.runtime.store.groups.get(group.id)!.ended).toBeUndefined()
    expect(h.relays(h.runtime.masterId).filter(item => item.kind === 'group_ended')).toEqual([])
    expect(h.runtime.store.receipts.waiting()).toEqual([])
    // A result is refused until the group ended.
    const resultText = '两个仓库都已完成，两个 MR 均已合入。'
    await expect(h.runTool(h.runtime.masterId, 'orchestrator_reply', { ticket_id: webId, purpose: 'result', text: resultText }))
      .rejects.toThrow('The requirement group has not ended; send its result once every ticket ended')

    // The first MR merges: its ticket ends, its peer is told, and the group stays open.
    const closeWeb = new Date().toISOString()
    h.runtime.engine.threadClosed({ source: 'gitlab', id: 'web:mr:12' }, 'merged', closeWeb)
    await h.runtime.idle(); await h.runtime.sendReplies()
    expect(h.runtime.store.tickets.get(webId)!.ended).toMatchObject({ outcome: 'merged' })
    expect(h.runtime.store.groups.get(group.id)!.ended).toBeUndefined()
    expect(h.runtime.store.tickets.get(mainId)!.inputs).toContainEqual(expect.objectContaining({ kind: 'peer', from: webId, event: 'ended' }))
    const eventText = h.delivered(`worker-${mainId}`).at(-1)!.text
    expect(eventText).toContain(`Peer event from ticket ${webId} (repository web)`)
    expect(eventText).toContain('ended with outcome merged')
    expect(h.relays(h.runtime.masterId).filter(item => item.kind === 'group_ended')).toEqual([])
    expect(h.noticesOf(h.runtime.masterId).filter(notice => 'ticket_ended' in notice)).toEqual([])
    expect(h.runtime.store.receipts.waiting()).toEqual([])
    // A peer that ended takes no more messages.
    await expect(h.runTool(`worker-${mainId}`, 'orchestrator_group_message', { to_ticket_id: webId, text: 'late' })).rejects.toThrow('has ended')

    // The second MR merges: the group ends, the main Session gets one group_ended relay, and one merged notice per channel goes out.
    const closeMain = new Date().toISOString()
    h.runtime.engine.threadClosed({ source: 'gitlab', id: 'mr:9' }, 'merged', closeMain)
    await h.runtime.idle(); await h.runtime.sendReplies(); await h.runtime.idle()
    const ended = h.runtime.store.groups.get(group.id)!
    expect(ended.ended).toEqual({ at: closeMain, outcome: 'merged' })
    const endedRelays = h.relays(h.runtime.masterId).filter(item => item.kind === 'group_ended')
    expect(endedRelays).toHaveLength(1)
    expect(endedRelays[0]).toMatchObject({ kind: 'group_ended',
      group: { group_id: group.id, name: group.name, directory: group.directory, outcome: 'merged', ended: { at: closeMain, outcome: 'merged' },
        repositories: [
          { repo_id: 'web', role: 'change', ticket_id: webId, state: 'merged', primary: true, read: `ticket/${webId}`,
            ended: { at: closeWeb, by: 'executor', outcome: 'merged' } },
          { repo_id: 'main', role: 'change', ticket_id: mainId, state: 'merged', primary: false, read: `ticket/${mainId}`,
            ended: { at: closeMain, by: 'executor', outcome: 'merged' } }] },
      tickets: [expect.objectContaining({ ticket_id: webId, state: 'merged', repo_id: 'web', group_id: group.id }),
        expect.objectContaining({ ticket_id: mainId, state: 'merged', repo_id: 'main', group_id: group.id })] })
    expect(String(endedRelays[0]!.note)).toContain('orchestrator_reply purpose=result')
    // No per-ticket end notices reach the main Session; its worker reports did.
    expect(h.noticesOf(h.runtime.masterId).filter(notice => 'ticket_ended' in notice)).toEqual([])
    expect(h.relays(h.runtime.masterId).filter(item => item.kind === 'worker_report').map(item => (item.ticket as { ticket_id: string }).ticket_id))
      .toEqual(expect.arrayContaining([webId, mainId]))
    // The two MR notices are merged into one message for the Feishu conversation, from the primary ticket, sent once.
    const noticeId = key('group-terminal', group.id, JSON.stringify(trigger.channel), 'merged')
    const notice = h.runtime.store.receipts.get(noticeId)!
    expect(notice).toMatchObject({ id: noticeId, kind: 'notice', ticketId: webId, channel: trigger.channel, status: 'sent' })
    expect(notice.text).toBe(`[web!12](${WEB_PROJECT}/-/merge_requests/12) 已合并。 [MR !9](${MAIN_PROJECT}/-/merge_requests/9) 已合并。`)
    const larkCalls = vi.mocked(Commands.prototype.lark).mock.calls.filter(call => JSON.stringify(call).includes('已合并'))
    expect(larkCalls).toHaveLength(1)

    // The group's one result may now be sent with any ticket id; the same text is delivered once, to the primary source conversation.
    expect(await h.runTool(h.runtime.masterId, 'orchestrator_reply', { ticket_id: mainId, purpose: 'result', text: resultText })).toEqual({ status: 'sent' })
    expect(await h.runTool(h.runtime.masterId, 'orchestrator_reply', { ticket_id: webId, purpose: 'result', text: resultText })).toEqual({ status: 'sent' })
    const resultId = key('reply', 'group', group.id, resultText)
    expect(h.runtime.store.receipts.get(resultId)).toMatchObject({ id: resultId, text: resultText, ticketId: webId, channel: trigger.channel, status: 'sent' })
    expect(vi.mocked(Commands.prototype.lark).mock.calls.filter(call => JSON.stringify(call).includes(resultText))).toHaveLength(1)
    // The panel reads the repository, role and group of each member and the group's members in order.
    const detail = await h.runtime.store.tickets.get(webId), main = h.runtime.store.tickets.get(mainId)
    expect(detail && main).toBeTruthy()
    const { ticketDetail, ticketList } = await import('../src/app/views/tickets.ts')
    const view = { store: h.runtime.store, sources: h.runtime.sources, links: h.runtime.links() }
    const row = (await ticketList(view, 'ended', 0, 10)).items.find(item => item.id === webId)!
    expect(row).toMatchObject({ repo: { id: 'web', role: 'change' }, group_id: group.id,
      group: { id: group.id, name: group.name, primary: true, primaryTicketId: webId } })
    const shown = ticketDetail(view, mainId)!
    expect(shown).toMatchObject({ repo: { id: 'main', role: 'change' }, group_id: group.id,
      group: { id: group.id, name: group.name, primary: false, primaryTicketId: webId, repos: [
        { ticketId: webId, repoId: 'web', role: 'change', title: '修复登录并调整接口', state: 'merged', primary: true },
        { ticketId: mainId, repoId: 'main', role: 'change', title: '修复登录并调整接口', state: 'merged', primary: false }] } })
    // Cleaning an ended ticket's directory leaves the shared group directory and its contents in place.
    writeFileSync(join(group.directory, 'runtime.json'), '{"web":3000,"api":4000}')
    await h.runtime.workspaces.clean(webTicket2.execution!.name, true)
    expect(existsSync(webTicket2.execution!.directory)).toBe(false)
    expect(existsSync(group.directory)).toBe(true)
    expect(existsSync(join(group.directory, 'runtime.json'))).toBe(true)

    // An unaddressed message on the merged group's source thread resumes nothing: it becomes an ordinary candidate.
    const unaddressed = feishu('5', '再加一个按钮', { root_id: 'om_1', mentions: [] })
    h.runtime.receive(unaddressed)
    await h.runtime.idle()
    expect(h.runtime.store.tickets.get(webId)!.ended).toMatchObject({ outcome: 'merged' })
    expect(h.runtime.store.groups.get(group.id)!.ended).toBeDefined()
    expect(h.relays(h.runtime.masterId).filter(item => item.kind === 'candidate' && item.trigger_id === unaddressed.id))
      .toEqual([expect.objectContaining({ strength: 'inferred' })])
    await h.route({ kind: 'ignore', trigger_id: unaddressed.id, reason: 'Ordinary discussion.' })
    // An addressed follow-up on the source thread resumes the primary ticket and reopens the group; when it ends again with the
    // same outcome, its merged notice is not sent again (same id), while the main Session gets a new group_ended relay.
    h.runtime.receive(feishu('6', '@bot 再加一个按钮', { root_id: 'om_1' }))
    await h.runtime.idle()
    expect(h.runtime.store.tickets.get(webId)!.ended).toBeUndefined()
    expect(h.runtime.store.groups.get(group.id)!.ended).toBeUndefined()
    await new Promise(resolve => setTimeout(resolve, 5))
    await h.runTool(`worker-${webId}`, 'orchestrator_report', { state: 'ready', summary: '按钮也加好了' })
    await h.runtime.idle(); await h.runtime.sendReplies(); await h.runtime.idle()
    const reended = h.runtime.store.groups.get(group.id)!
    expect(reended.ended).toMatchObject({ outcome: 'merged' })
    expect(reended.ended!.at).not.toBe(closeMain)
    expect(h.relays(h.runtime.masterId).filter(item => item.kind === 'group_ended')).toHaveLength(2)
    expect(h.runtime.store.receipts.get(noticeId)!.text).toBe(notice.text)
    expect(vi.mocked(Commands.prototype.lark).mock.calls.filter(call => JSON.stringify(call).includes('已合并'))).toHaveLength(1)
    expect(h.runtime.store.receipts.waiting()).toEqual([])
  })

  it('lets the main Session read the group, its members and a companion URL reference from a candidate', async () => {
    const trigger = feishu('1', '@bot 把登录页改一下，接口也一起改')
    h.runtime.receive(trigger); await h.runtime.idle()
    const routed = await h.route({ kind: 'accept', trigger_id: trigger.id, title: '修复登录并调整接口', worktree_name: 'fix-login',
      acknowledgement: '收到，修复登录页并调整接口。', repos: [{ repo_id: 'web' }, { repo_id: 'main' }] })
    await h.runtime.idle()
    const [webId, mainId] = (routed.ticket_ids as string[]) as [string, string]
    // The web ticket follows its companion MR, so a Feishu message naming that MR URL reads back to it.
    h.runtime.store.tickets.save({ ...h.runtime.store.tickets.get(webId)!, follows: [{ thread: 'gitlab:web:mr:12', own: true }] })
    h.runtime.store.threads.save({ key: 'gitlab:web:mr:12', ref: { source: 'gitlab', id: 'web:mr:12' }, createdAt: '2026-09-09T00:00:00Z',
      subscriptions: [webId], correlated: [], pending: [], meta: {} })
    h.runtime.receive(feishu('9', `@bot 看看 ${WEB_PROJECT}/-/merge_requests/12 的进展`)); await h.runtime.idle()
    const candidate = h.relays(h.runtime.masterId).filter(item => item.kind === 'candidate').at(-1)!
    const groupId = (routed.group as { group_id: string }).group_id
    expect(candidate.repositories).toEqual([
      { id: 'main', forge: 'gitlab', project: 'acme/widgets', primary: true, default_branch: 'main' },
      { id: 'web', forge: 'gitlab', project: 'acme/web', description: 'Frontend web app', primary: false, default_branch: 'main' },
      { id: 'proto', forge: 'gitlab', project: 'acme/proto', description: 'Protobuf API contract', primary: false, default_branch: 'main' }])
    expect(candidate.referenced_tickets).toEqual([expect.objectContaining({ ticket_id: webId, repo_id: 'web', group_id: groupId })])
    expect(candidate).not.toHaveProperty('source_repo')
    // The main Session reads each member ticket with its repository and group, and sees the group through the route answer.
    const web = await h.runTool(h.runtime.masterId, 'orchestrator_read', { resource: `ticket/${webId}` }) as Record<string, unknown>
    expect(web).toMatchObject({ ticket_id: webId, repo_id: 'web', repo_role: 'change', group_id: (routed.group as { group_id: string }).group_id })
    expect(h.runtime.store.tickets.get(mainId)!.groupId).toBe((routed.group as { group_id: string }).group_id)
  })
})

describe('repository commands and shared group directory', () => {
  const globalPrepare = 'mkdir -p "$DSH_SUPERAGENT_DIR"; printf "global:%s" "$DSH_SUPERAGENT_REPO_ID" > "$DSH_SUPERAGENT_DIR/prepare-command.txt"; '
    + 'printf "%s|%s|%s|%s|%s" "$DSH_SUPERAGENT_REPO_ID" "$DSH_SUPERAGENT_REPO_ROLE" "$DSH_SUPERAGENT_GROUP_ID" "$DSH_SUPERAGENT_GROUP_NAME" "$DSH_SUPERAGENT_GROUP_DIR" > "$DSH_SUPERAGENT_DIR/prepare-env.txt"; '
    + ': > "$DSH_SUPERAGENT_GROUP_DIR/prepared-$DSH_SUPERAGENT_REPO_ID"'
  const webPrepare = 'mkdir -p "$DSH_SUPERAGENT_DIR"; printf "web:%s" "$DSH_SUPERAGENT_REPO_ID" > "$DSH_SUPERAGENT_DIR/prepare-command.txt"; '
    + 'printf "%s|%s|%s|%s|%s" "$DSH_SUPERAGENT_REPO_ID" "$DSH_SUPERAGENT_REPO_ROLE" "$DSH_SUPERAGENT_GROUP_ID" "$DSH_SUPERAGENT_GROUP_NAME" "$DSH_SUPERAGENT_GROUP_DIR" > "$DSH_SUPERAGENT_DIR/prepare-env.txt"; '
    + ': > "$DSH_SUPERAGENT_GROUP_DIR/prepare-web-override"'
  const globalCleanup = 'printf "global:%s" "$DSH_SUPERAGENT_REPO_ID" > "${DSH_SUPERAGENT_GROUP_DIR:-$PWD}/cleanup-$DSH_SUPERAGENT_REPO_ID.txt"; rm -rf "$DSH_SUPERAGENT_DIR"'
  const webCleanup = 'printf "web:%s" "$DSH_SUPERAGENT_REPO_ID" > "${DSH_SUPERAGENT_GROUP_DIR:-$PWD}/cleanup-web.txt"; rm -rf "$DSH_SUPERAGENT_DIR"'

  it('uses a repository\'s own prepare and cleanup commands over the global ones, passes the group environment, and rebuilds a missing shared directory', async () => {
    await h.stop()
    h = await startGitlabRuntime({ globalPrepare, webPrepare, globalCleanup, webCleanup })
    const trigger = feishu('1', '@bot 三个仓库一起改')
    h.runtime.receive(trigger); await h.runtime.idle()
    const routed = await h.route({ kind: 'accept', trigger_id: trigger.id, title: '三个仓库一起改', worktree_name: 'all-repos', acknowledgement: '收到。',
      repos: [{ repo_id: 'web', role: 'change' }, { repo_id: 'proto', role: 'change' }, { repo_id: 'main', role: 'change' }] })
    await h.runtime.idle()
    const repos = (routed.group as { repositories: { repo_id: string; ticket_id: string }[] }).repositories
    const [webId, protoId, mainId] = repos.map(entry => entry.ticket_id) as [string, string, string]
    const [web, proto, main] = [webId, protoId, mainId].map(id => h.runtime.store.tickets.get(id)!)
    const group = h.runtime.store.groups.get(web!.groupId!)!
    const read = (ticket: { execution?: { directory?: string } }, file: string) => readFileSync(join(ticket.execution!.directory!, file), 'utf8')
    // The shared directory existed before prepare ran; web's own prepare command replaced the global one, while proto and main ran the global one.
    expect(existsSync(join(group.directory, 'prepare-web-override'))).toBe(true)
    expect(existsSync(join(group.directory, 'prepared-web'))).toBe(false)
    for (const marker of ['prepared-proto', 'prepared-main']) expect(existsSync(join(group.directory, marker))).toBe(true)
    expect(read(web!, 'prepare-command.txt')).toBe('web:web')
    expect(read(proto!, 'prepare-command.txt')).toBe('global:proto')
    expect(read(main!, 'prepare-command.txt')).toBe('global:main')
    // Each prepare command saw its repository, role, group id, name and shared directory.
    expect(read(web!, 'prepare-env.txt')).toBe(`web|change|${group.id}|${group.name}|${group.directory}`)
    expect(read(proto!, 'prepare-env.txt')).toBe(`proto|change|${group.id}|${group.name}|${group.directory}`)
    expect(read(main!, 'prepare-env.txt')).toBe(`main|change|${group.id}|${group.name}|${group.directory}`)

    // Every ticket reporting ready ends the group without an MR; only the group relay is delivered.
    for (const id of [webId, protoId, mainId]) {
      expect(await h.runTool(`worker-${id}`, 'orchestrator_report', { state: 'ready', summary: `${id} done` })).toMatchObject({ reported: true })
    }
    await h.runtime.idle(); await h.runtime.sendReplies()
    expect(h.runtime.store.groups.get(group.id)!.ended).toMatchObject({ outcome: 'completed' })
    expect(h.relays(h.runtime.masterId).filter(item => item.kind === 'group_ended')).toHaveLength(1)
    expect(h.runtime.store.receipts.waiting()).toEqual([])

    // Cleaning an ended ticket's directory runs its repository's cleanup command; the shared group directory stays.
    await h.runtime.workspaces.clean(web!.execution!.name, true)
    expect(existsSync(web!.execution!.directory)).toBe(false)
    expect(readFileSync(join(group.directory, 'cleanup-web.txt'), 'utf8')).toBe('web:web')
    await h.runtime.workspaces.clean(proto!.execution!.name, true)
    expect(existsSync(proto!.execution!.directory)).toBe(false)
    expect(readFileSync(join(group.directory, 'cleanup-proto.txt'), 'utf8')).toBe('global:proto')
    await h.runtime.workspaces.clean(main!.execution!.name, true)
    expect(existsSync(main!.execution!.directory)).toBe(false)
    expect(readFileSync(join(group.directory, 'cleanup-main.txt'), 'utf8')).toBe('global:main')
    expect(existsSync(group.directory)).toBe(true)
    // A directory no ticket names runs the global cleanup command, with an empty ticket id and no group directory.
    const orphan = join(h.directory, 'work', 'orphan-dir')
    mkdirSync(orphan, { recursive: true })
    await h.runtime.workspaces.clean('orphan-dir', true)
    expect(existsSync(orphan)).toBe(false)
    expect(readFileSync(join(h.directory, 'work', 'cleanup-.txt'), 'utf8')).toBe('global:')

    // Removing the shared directory and resuming the primary ticket rebuilds it and runs web's prepare command again.
    rmSync(group.directory, { recursive: true, force: true })
    h.runtime.receive(feishu('5', '再补一下', { root_id: 'om_1', mentions: [] }))
    await h.runtime.idle()
    expect(h.runtime.store.tickets.get(webId)!.ended).toBeUndefined()
    expect(h.runtime.store.groups.get(group.id)!.ended).toBeUndefined()
    expect(existsSync(group.directory)).toBe(true)
    expect(existsSync(join(group.directory, 'prepare-web-override'))).toBe(true)
    expect(existsSync(join(h.runtime.store.tickets.get(webId)!.execution!.directory!, 'prepare-command.txt'))).toBe(true)
  })
})

describe('routing and assessing repositories', () => {
  it('refuses an unknown repository and returns the group card and ticket ids from route and orchestrator_eval_decide', async () => {
    const request = feishu('1', '@bot 改一下首页')
    h.runtime.receive(request); await h.runtime.idle()
    await expect(h.route({ kind: 'accept', trigger_id: request.id, title: 'Home', worktree_name: 'fix-home', acknowledgement: '收到。',
      repos: [{ repo_id: 'mobile' }] })).rejects.toThrow('Unknown repository "mobile"; this deployment\'s repositories are main, web, proto')
    expect(h.runtime.store.tickets.list()).toEqual([])
    expect(h.runtime.store.groups.list()).toEqual([])
    // An explicit accept answers with the primary ticket card, the group card and every ticket id.
    const routed = await h.route({ kind: 'accept', trigger_id: request.id, title: 'Home', worktree_name: 'fix-home', acknowledgement: '收到。',
      repos: [{ repo_id: 'web', role: 'change' }, { repo_id: 'proto', role: 'context' }] })
    await h.runtime.idle()
    expect(routed).toMatchObject({ decision: 'accept', group: { name: expect.stringMatching(/^fix-home-[0-9a-f]{12}$/), repositories: [
      { repo_id: 'web', role: 'change', primary: true }, { repo_id: 'proto', role: 'context', primary: false }] } })
    const routedIds = routed.ticket_ids as string[]
    expect(routedIds).toHaveLength(2)
    expect((routed.ticket as { ticket_id: string }).ticket_id).toBe(routedIds[0])
    expect(routed.group).not.toHaveProperty('ended')

    // A proactive assessment declares repositories too; its eval payload shows the catalog and its answer names the group.
    const proposal = feishu('2', '把副标题改成“浏览网页”', { mentions: [] })
    h.runtime.receive(proposal); await h.runtime.idle()
    const evaluated = await h.runTool(h.runtime.masterId, 'orchestrator_eval', { trigger_id: proposal.id }) as Record<string, unknown>
    expect(evaluated.repositories).toEqual([
      { id: 'main', forge: 'gitlab', project: 'acme/widgets', primary: true, default_branch: 'main' },
      { id: 'web', forge: 'gitlab', project: 'acme/web', description: 'Frontend web app', primary: false, default_branch: 'main' },
      { id: 'proto', forge: 'gitlab', project: 'acme/proto', description: 'Protobuf API contract', primary: false, default_branch: 'main' }])
    expect(evaluated).not.toHaveProperty('source_repo')
    const decision = await h.runTool(h.runtime.masterId, 'orchestrator_eval_decide', { trigger_id: proposal.id, decision: 'accept', title: '文案修订',
      worktree_name: 'copy-fix', scope: '改副标题', reason: 'explicit copy change', intent_evidence: 'quoted', acknowledgement: '收到，把副标题改成“浏览网页”。',
      // A Feishu candidate is judged on the six enabled rules that apply to Feishu (the review rules apply only to code hosts).
      rule_assessments: [{ rule_id: 'copy', matched: true, reason: 'copy change' }, { rule_id: 'visual', matched: false, reason: 'not visual' },
        { rule_id: 'plan-change', matched: false, reason: 'no plan change' }, { rule_id: 'api-change', matched: false, reason: 'no API change' },
        { rule_id: 'research', matched: false, reason: 'not a question' }, { rule_id: 'bug-triage', matched: false, reason: 'not a bug report' }],
      direction: { implementation_requested: true, target_basis: 'specified', requires_design_decision: false, evidence: 'it names the text' },
      repos: [{ repo_id: 'web' }, { repo_id: 'proto', role: 'context' }] })
    await h.runtime.idle()
    expect(decision).toMatchObject({ decision: 'accept', group: { repositories: [
      { repo_id: 'web', role: 'change', primary: true }, { repo_id: 'proto', role: 'context', primary: false }] } })
    const decisionIds = decision.ticket_ids as string[]
    expect(decisionIds).toHaveLength(2)
    expect((decision.ticket as { ticket_id: string }).ticket_id).toBe(decisionIds[0])
    const groupId = (decision.group as { group_id: string }).group_id
    expect(h.runtime.store.groups.get(groupId)!.repos.map(entry => [entry.repoId, entry.role])).toEqual([['web', 'change'], ['proto', 'context']])
  })
})

describe('a repo-bound GitLab source', () => {
  it('prepends its source repository as a context primary ticket, keeps context tickets read-only, and merges one outcome', async () => {
    const trigger = mrTrigger('web', 12, { addressed: 'mention', text: '请把接口改成新的分页方式' })
    h.runtime.receive(trigger); await h.runtime.idle()
    const candidate = h.relays(h.runtime.masterId).filter(item => item.kind === 'candidate').at(-1)!
    expect(candidate).toMatchObject({ source_repo: 'web', thread: 'gitlab:web:mr:12' })
    expect(candidate.repositories).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'web', primary: false })]))
    // Only proto is declared as a change: the source repository web is prepended as context and stays primary.
    const routed = await h.route({ kind: 'accept', trigger_id: trigger.id, title: '改接口分页', worktree_name: 'page-api', acknowledgement: '收到。',
      repos: [{ repo_id: 'proto', role: 'change' }] })
    await h.runtime.idle()
    const group = routed.group as { group_id: string; repositories: { repo_id: string; role: string; ticket_id: string; primary: boolean }[] }
    expect(group.repositories.map(entry => [entry.repo_id, entry.role, entry.primary])).toEqual([['web', 'context', true], ['proto', 'change', false]])
    const [webId, protoId] = group.repositories.map(entry => entry.ticket_id) as [string, string]
    const webTicket = h.runtime.store.tickets.get(webId)!, protoTicket = h.runtime.store.tickets.get(protoId)!
    expect(webTicket.execution).toMatchObject({ repoId: 'web', role: 'context' })
    expect(protoTicket.execution).toMatchObject({ repoId: 'proto', role: 'change' })
    // The acknowledgement went once, from the primary context ticket, to the source MR.
    expect(h.runtime.store.receipts.get(key('ack', trigger.id))).toMatchObject({ ticketId: webId, kind: 'acknowledgement' })
    // A context ticket may not claim a review or open one; it reports ready directly and ends completed.
    await expect(h.runTool(`worker-${webId}`, 'orchestrator_report', { state: 'ready', summary: '无需改动', mr_number: 12 }))
      .rejects.toThrow('This context-repository ticket only reads repository web and binds no review; omit mr_number and report ready or dropped')
    await expect(h.runTool(`worker-${webId}`, 'gitlab_mr_create', { source_branch: 'agent/x', title: 'x', description: 'x' }))
      .rejects.toThrow('context only')
    expect(h.runtime.store.tickets.get(webId)!.follows ?? []).toEqual([])
    expect(await h.runTool(`worker-${webId}`, 'orchestrator_report', { state: 'ready', summary: '接口无需改动，已确认兼容' })).toMatchObject({ reported: true })
    await h.runtime.idle()
    expect(h.runtime.store.tickets.get(webId)!.ended).toMatchObject({ outcome: 'completed' })
    expect(h.runtime.store.groups.get(group.group_id)!.ended).toBeUndefined()
    // The change ticket binds its MR in proto's own project and waits; merging it ends the group as completed (completed + merged).
    h.routes.set('projects/44/merge_requests/7', agentMr(44, 'acme/proto', 7, `agent/${protoTicket.execution!.name}`))
    expect(await h.runTool(`worker-${protoId}`, 'orchestrator_report', { state: 'ready', summary: 'proto 已更新，MR !7', mr_number: 7 })).toMatchObject({ reported: true })
    await h.runtime.idle()
    expect(h.gitlabCalls).toContain('projects/44/merge_requests/7')
    expect(h.runtime.store.tickets.get(protoId)!.follows).toContainEqual(expect.objectContaining({ thread: 'gitlab:proto:mr:7', own: true }))
    const closeProto = new Date().toISOString()
    h.runtime.engine.threadClosed({ source: 'gitlab', id: 'proto:mr:7' }, 'merged', closeProto)
    await h.runtime.idle(); await h.runtime.sendReplies(); await h.runtime.idle()
    const ended = h.runtime.store.groups.get(group.group_id)!
    expect(ended.ended).toEqual({ at: closeProto, outcome: 'completed' })
    const relay = h.relays(h.runtime.masterId).filter(item => item.kind === 'group_ended').at(-1)!
    expect(relay.group).toMatchObject({ outcome: 'completed', ended: { at: closeProto, outcome: 'completed' }, repositories: [
      { repo_id: 'web', role: 'context', state: 'completed', primary: true, ended: { outcome: 'completed' } },
      { repo_id: 'proto', role: 'change', state: 'merged', primary: false, ended: { at: closeProto, by: 'executor', outcome: 'merged' } }] })
    // The source channels are GitLab's, which show merges themselves; no chat termination notice is sent.
    expect(h.runtime.store.receipts.waiting()).toEqual([])
    expect(vi.mocked(Commands.prototype.lark).mock.calls.filter(call => JSON.stringify(call).includes('已合并'))).toHaveLength(0)
  })
})

describe('GitLab completion reactions', () => {
  it('replaces every acknowledgement of a single ticket with ✅ on ready, and not on progress', async () => {
    const trigger = mrTrigger('web', 12, { addressed: 'mention', text: '请把接口改成新的分页方式', react: { description: 'true' } })
    const url = 'https://gitlab.example.com/acme/web/-/merge_requests/12'
    const awards = trackAwards(h, 'projects/43/merge_requests/12/award_emoji')
    const followupAwards = trackAwards(h, 'projects/43/merge_requests/12/notes/99/award_emoji')
    h.runtime.receive(trigger); await h.runtime.idle()
    const routed = await h.route({ kind: 'accept', trigger_id: trigger.id, title: '改接口分页', worktree_name: 'page-api', acknowledgement: '收到。',
      repos: [{ repo_id: 'web', role: 'change' }] })
    await h.runtime.idle(); await h.runtime.sendReplies(); await h.runtime.idle()
    const ticketId = (routed.ticket as { ticket_id: string }).ticket_id
    const ackId = key('ack', trigger.id)
    expect(h.runtime.store.receipts.get(ackId)).toMatchObject({ ticketId, kind: 'acknowledgement', status: 'sent' })
    expect(awards.map(item => item.name)).toEqual(['eyes'])
    // A second acknowledgement on the same ticket is replaced together with the first once the work is ready.
    const followup: Trigger = { id: key('gitlab-note', 'web:mr:12', '99'), source: 'gitlab', threads: [{ source: 'gitlab', id: 'web:mr:12' }],
      actor: { source: 'gitlab', id: 'alice' }, human: true, at: '2026-09-09T00:00:09Z', text: '也请看看边界情况', url: `${url}#note_99`,
      channel: gitlabChannel(true, 12, 'discussionabc', `${url}#note_99`, { note: '99' }, { id: 'web', project: 'acme/web' }),
      meta: { iid: 12, isMr: true, kind: 'note', noteId: 99, discussionId: 'discussionabc', repoId: 'web' } }
    h.runtime.receive(followup); await h.runtime.idle()
    const followupAck = h.runtime.engine.reply({ purpose: 'acknowledgement', ticketId, triggerId: followup.id, text: '收到，继续看边界。' })
    await h.runtime.idle(); await h.runtime.sendReplies(); await h.runtime.idle()
    expect(h.runtime.store.receipts.get(followupAck.id)).toMatchObject({ ticketId, kind: 'acknowledgement', status: 'sent' })
    expect(followupAwards.map(item => item.name)).toEqual(['eyes'])
    // A progress report is not completion.
    await h.runTool(`worker-${ticketId}`, 'orchestrator_report', { state: 'progress', summary: '等 CI' })
    await h.runtime.idle(); await h.runtime.sendReplies(); await h.runtime.idle()
    expect(h.runtime.store.receipts.forTicket(ticketId).filter(item => item.kind === 'completion')).toEqual([])
    expect(awards.map(item => item.name)).toEqual(['eyes'])
    expect(followupAwards.map(item => item.name)).toEqual(['eyes'])
    // ready completes the ticket and leaves ✅ in place of the account's 👀 on both targets.
    await h.runTool(`worker-${ticketId}`, 'orchestrator_report', { state: 'ready', summary: '改好了' })
    await h.runtime.idle(); await h.runtime.sendReplies(); await h.runtime.idle()
    expect(h.runtime.store.tickets.get(ticketId)!.ended).toMatchObject({ outcome: 'completed' })
    const completions = h.runtime.store.receipts.forTicket(ticketId).filter(item => item.kind === 'completion')
    expect(completions).toHaveLength(2)
    expect(completions).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: key('done', ackId), kind: 'completion', ticketId, status: 'sent' }),
      expect.objectContaining({ id: key('done', followupAck.id), kind: 'completion', ticketId, status: 'sent' })]))
    expect(awards.map(item => item.name)).toEqual([DONE_EMOJI])
    expect(followupAwards.map(item => item.name)).toEqual([DONE_EMOJI])
  })

  it('waits until every member of a requirement group is ready before replacing the primary\'s acknowledgement', async () => {
    const trigger = mrTrigger('web', 12, { addressed: 'mention', text: '请把接口改成新的分页方式', react: { description: 'true' } })
    const awards = trackAwards(h, 'projects/43/merge_requests/12/award_emoji')
    h.runtime.receive(trigger); await h.runtime.idle()
    const routed = await h.route({ kind: 'accept', trigger_id: trigger.id, title: '改接口分页', worktree_name: 'page-api', acknowledgement: '收到。',
      repos: [{ repo_id: 'proto', role: 'change' }] })
    await h.runtime.idle(); await h.runtime.sendReplies(); await h.runtime.idle()
    const group = routed.group as { group_id: string; repositories: { repo_id: string; ticket_id: string }[] }
    const [webId, protoId] = group.repositories.map(entry => entry.ticket_id) as [string, string]
    const ackId = key('ack', trigger.id)
    const completions = () => h.runtime.store.receipts.forTicket(webId).filter(item => item.kind === 'completion')
    expect(h.runtime.store.receipts.get(ackId)).toMatchObject({ ticketId: webId, kind: 'acknowledgement', status: 'sent' })
    expect(awards.map(item => item.name)).toEqual(['eyes'])
    // The primary context ticket finishes first; the peer is still working, so the acknowledgement stays 👀.
    await h.runTool(`worker-${webId}`, 'orchestrator_report', { state: 'ready', summary: '接口无需改动，已确认兼容' })
    await h.runtime.idle(); await h.runtime.sendReplies(); await h.runtime.idle()
    expect(h.runtime.store.tickets.get(webId)!.ended).toMatchObject({ outcome: 'completed' })
    expect(completions()).toEqual([])
    expect(awards.map(item => item.name)).toEqual(['eyes'])
    // When the last member reports ready, the primary's acknowledgement becomes ✅ even though its MR is not merged yet.
    const proto = h.runtime.store.tickets.get(protoId)!
    h.routes.set('projects/44/merge_requests/7', agentMr(44, 'acme/proto', 7, `agent/${proto.execution!.name}`))
    expect(await h.runTool(`worker-${protoId}`, 'orchestrator_report', { state: 'ready', summary: 'proto 已更新', mr_number: 7 }))
      .toMatchObject({ reported: true })
    await h.runtime.idle(); await h.runtime.sendReplies(); await h.runtime.idle()
    expect(h.runtime.store.groups.get(group.group_id)!.ended).toBeUndefined()
    expect(completions()).toEqual([expect.objectContaining({ id: key('done', ackId), kind: 'completion', ticketId: webId, status: 'sent' })])
    expect(awards.map(item => item.name)).toEqual([DONE_EMOJI])
  })
})

describe('a result to a Feishu follow-up', () => {
  it('sends a GitLab ticket\'s result to the Feishu thread where the follow-up asked, not to its source MR', async () => {
    const request = mrTrigger('main', 9, { addressed: 'mention', text: '请把 Before Fogfall Web 地图 UI 重新提交一下' })
    h.runtime.receive(request); await h.runtime.idle()
    const routed = await h.route({ kind: 'accept', trigger_id: request.id, title: '重新提交 Before Fogfall Web 地图 UI',
      worktree_name: 'fogfall-web-ui', acknowledgement: '收到。' })
    await h.runtime.idle()
    const ticketId = (routed.ticket as { ticket_id: string }).ticket_id
    // The ticket is subscribed to the Feishu topic first; the follow-up then reaches its worker by fan-out, as in the incident.
    const topic = feishu('6', '@bot 什么情况了', { root_id: 'om_root_webapp8' })
    h.runtime.receive(topic); await h.runtime.idle()
    expect(await h.route({ kind: 'attach', ticket_id: ticketId, trigger_id: topic.id })).toMatchObject({ kind: 'attach' })
    await h.runtime.idle()
    const followUp = feishu('7', '@bot 把 webapp 8 相关的内容单独提一个 MR 吧', { root_id: 'om_root_webapp8' })
    const followUpChannel = followUp.channel!, targetMessage = followUpChannel.address.messageId!
    h.runtime.receive(followUp); await h.runtime.idle()
    expect(h.runtime.store.tickets.get(ticketId)!.inputs.some(input => input.kind === 'trigger' && input.triggerId === followUp.id)).toBe(true)
    await h.runTool(`worker-${ticketId}`, 'orchestrator_report', { state: 'ready', summary: '已拆出独立 MR !414', reply_to_trigger_id: followUp.id })
    await h.runtime.idle()
    expect(h.relays(h.runtime.masterId).filter(item => item.kind === 'worker_report').at(-1)).toMatchObject({ state: 'ready', answer_to: followUp.id })
    const resultText = '已拆出独立 MR !414，可合并。'
    expect(await h.runTool(h.runtime.masterId, 'orchestrator_reply', { ticket_id: ticketId, purpose: 'result', trigger_id: followUp.id, text: resultText }))
      .toEqual({ status: 'sent' })
    expect(h.runtime.store.receipts.get(key('reply', followUp.id, resultText))).toMatchObject({ ticketId, channel: followUpChannel, text: resultText, status: 'sent' })
    const lark = vi.mocked(Commands.prototype.lark).mock.calls.map(([args]) => args)
    expect(lark.filter(args => args.includes('+messages-reply') && args.includes(targetMessage)))
      .toEqual([expect.arrayContaining(['--message-id', targetMessage, '--markdown', resultText])])
    // The result did not go to the GitLab MR the ticket started from.
    expect(vi.mocked(Commands.prototype.run).mock.calls.some(([, args]) => args.some(argument => argument.includes(resultText)))).toBe(false)
  })

  it('refuses a follow-up destination the worker did not report, then delivers the result to the source conversation', async () => {
    const request = mrTrigger('main', 9, { addressed: 'mention', text: '请把 Before Fogfall Web 地图 UI 重新提交一下' })
    h.runtime.receive(request); await h.runtime.idle()
    const routed = await h.route({ kind: 'accept', trigger_id: request.id, title: '重新提交 Before Fogfall Web 地图 UI',
      worktree_name: 'fogfall-web-ui', acknowledgement: '收到。' })
    await h.runtime.idle()
    const ticketId = (routed.ticket as { ticket_id: string }).ticket_id
    const followUp = feishu('7', '@bot 把 webapp 8 相关的内容单独提一个 MR 吧', { root_id: 'om_root_webapp8' })
    const targetMessage = followUp.channel!.address.messageId!
    h.runtime.receive(followUp); await h.runtime.idle()
    expect(await h.route({ kind: 'attach', ticket_id: ticketId, trigger_id: followUp.id })).toMatchObject({ kind: 'attach' })
    await h.runtime.idle()
    await h.runTool(`worker-${ticketId}`, 'orchestrator_report', { state: 'ready', summary: '已拆出独立 MR !414' })
    await h.runtime.idle()
    expect(h.relays(h.runtime.masterId).filter(item => item.kind === 'worker_report').at(-1)).not.toHaveProperty('answer_to')
    const resultText = '已拆出独立 MR !414，可合并。'
    await expect(h.runTool(h.runtime.masterId, 'orchestrator_reply', { ticket_id: ticketId, purpose: 'result', trigger_id: followUp.id, text: resultText }))
      .rejects.toThrow('only when the worker reported reply_to_trigger_id')
    expect(vi.mocked(Commands.prototype.lark).mock.calls.some(([args]) => args.includes('+messages-reply') && args.includes(targetMessage))).toBe(false)
    // Omitting trigger_id falls back to the source conversation: the ticket's MR shows the result.
    expect(await h.runTool(h.runtime.masterId, 'orchestrator_reply', { ticket_id: ticketId, purpose: 'result', text: resultText })).toEqual({ status: 'sent' })
    expect(h.runtime.store.receipts.get(key('reply', ticketId, resultText))).toMatchObject({ ticketId, status: 'sent' })
    expect(vi.mocked(Commands.prototype.run).mock.calls.some(([, args]) => args.some(argument => argument.includes(resultText)))).toBe(true)
  })
})
