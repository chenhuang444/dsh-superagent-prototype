/**
 * A mixed deployment (GitLab primary + an added Gerrit connection) started for real: the main Session's prompt, skills, read
 * grammar and links; each worker's prompt, skills, tools, read scope and environment follow its repository's forge; and review
 * end notices come from the forge of the repository each ticket worked in, for a single ticket and a requirement group.
 */
import { Context } from '@deepseek-ai/cordis'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import { Commands } from '../src/infra/commands.ts'
import { credentialHelper, workerGitConfig } from '../src/infra/environment.ts'
import { Runtime } from '../src/app/runtime.ts'
import { Store } from '../src/app/store.ts'
import { SettingsSchema } from '../src/policy.ts'
import { useForgeTexts } from '../src/app/context.ts'
import { gitlabKind } from '../src/sources/gitlab.ts'
import { gerritKind } from '../src/sources/gerrit.ts'
import { gitlabForge } from '../src/forge/gitlab.ts'
import { gerritForge } from '../src/forge/gerrit.ts'
import { workerSessionId } from '../src/executor/dsh.ts'
import { change, execution, gerritApi, ticket } from './fixtures/gerrit.ts'
import { testMachine } from './fixtures/deployment.ts'
import type { Ticket } from '../src/core/index.ts'

type Tool = { name: string; description: string; parameters: { properties: Record<string, { description?: string }> };
  execute: (args: unknown, execution: { signal: AbortSignal }) => Promise<unknown> }
type Section = (context: { signal?: AbortSignal }) => string
interface Skill { name: string; description: string; content: string }

const MR = { iid: 9, title: 'Fix', description: 'Body', state: 'opened', web_url: 'https://gitlab.example.com/acme/widgets/-/merge_requests/9',
  author: { username: 'alice' }, created_at: '2026-09-09T00:00:00Z', updated_at: '2026-09-09T00:00:00Z',
  source_branch: 'feat', target_branch: 'main', draft: false, labels: [] }

let directory: string
let runtime: Runtime
let api: { stop(): void }
let tools: Map<string, Map<string, Tool>>
let sections: Map<string, Section>
let skills: Map<string, Skill[]>

beforeAll(async () => {
  directory = mkdtempSync(join(tmpdir(), 'mixed-runtime-'))
  const GLAB = join(directory, 'glab')
  writeFileSync(GLAB, '#!/bin/sh\n', { mode: 0o755 })
  const credential = join(directory, 'gerrit.netrc')
  writeFileSync(credential, 'machine gerrit.example.com login agent-bot password test-secret\n', { mode: 0o600 })
  // The Gerrit setup and reads answer from fixtures; GitLab setup probes run through the subprocess mock below.
  api = gerritApi({
    'accounts/self/detail': { _account_id: 1000001, username: 'agent-bot', email: 'agent-bot@example.com', tags: ['SERVICE_USER'] },
    'accounts/self/emails': [{ email: 'agent-bot@example.com', preferred: true }],
    'accounts/self/groups': [],
    'projects/acme%2Fgerrit-app': { name: 'acme/gerrit-app' },
    'projects/acme%2Fgerrit-app/HEAD': { ref: 'refs/heads/main' },
    'projects/acme%2Fproto': { name: 'acme/proto' },
    'projects/acme%2Fproto/HEAD': { ref: 'refs/heads/master' },
    'changes/acme%2Fgerrit-app~12': change(12, { project: 'acme/gerrit-app', messages: [] }),
  })
  const answers: Record<string, string> = {
    [`${GLAB} api --hostname gitlab.example.com user`]: JSON.stringify({ id: 7, username: 'gitlab-bot', email: 'gitlab-bot@example.com', commit_email: 'gitlab-bot@example.com' }),
    [`${GLAB} api --hostname gitlab.example.com projects/acme%2Fwidgets`]: JSON.stringify({ id: 42, path_with_namespace: 'acme/widgets', default_branch: 'main',
      permissions: { project_access: { access_level: 30 } } }),
    [`${GLAB} api --hostname gitlab.example.com projects/acme%2Fweb`]: JSON.stringify({ id: 43, path_with_namespace: 'acme/web', default_branch: 'main',
      permissions: { project_access: { access_level: 30 } } }),
    ['git config -z --show-origin --get-all credential.https://gitlab.example.com.helper']: `file:${workerGitConfig(directory)}\0${credentialHelper(GLAB)}\0`,
  }
  const reader = (text: string) => ({ readFrom: () => ({ text, nextOffset: text.length, lossy: false }) })
  const subprocess = { spawn: (spec: { argv: readonly string[] }) => {
    const argv = [...spec.argv]
    while (argv[0] === 'env' || /^[A-Z_]+=/.test(argv[0] ?? '')) argv.shift()
    const collected = { stdout: reader(answers[argv.join(' ')] ?? ''), stderr: reader('') }
    return { done: Promise.resolve({ exitCode: 0, signal: null }), collected }
  } }
  const agents = new Map<string, { id: string; status: string; inbox: { nextTurn: UserMessage[]; nextStep: UserMessage[]; remove: (id: string) => boolean };
    followup: (message: UserMessage) => void; steer: (message: UserMessage) => void; inject: (message: UserMessage) => void;
    cancel: () => void; whenIdle: () => Promise<void>; session: { id: string; snapshotEvents: () => unknown[]; requestHeader: () => undefined; append: () => void };
    ctx: Context }>()
  tools = new Map(); sections = new Map(); skills = new Map()
  const create = async ({ sessionId }: { sessionId: string }) => {
    if (agents.has(sessionId)) return
    const agentCtx = new Context()
    const own = new Map<string, Tool>(), registered: Skill[] = []
    tools.set(sessionId, own); skills.set(sessionId, registered)
    agentCtx.reflect.provide('tools', { register: (tool: Tool) => { own.set(tool.name, tool); return () => own.delete(tool.name) },
      get: () => undefined, restrict: () => () => {}, guard: () => () => {} })
    agentCtx.reflect.provide('skills', { register: (skill: Skill) => { registered.push(skill); return () => {} } })
    agentCtx.reflect.provide('systemPrompt', { section: (spec: { text: Section }) => { sections.set(sessionId, spec.text); return () => {} } })
    const inbox = { nextTurn: [] as UserMessage[], nextStep: [] as UserMessage[],
      remove: (id: string) => [inbox.nextTurn, inbox.nextStep].some(list => {
        const at = list.findIndex(message => message.id === id)
        if (at >= 0) list.splice(at, 1)
        return at >= 0
      }) }
    const deliver = (queue: UserMessage[]) => (message: UserMessage) => { queue.push(message); agents.get(sessionId)!.status = 'running' }
    const session = { id: sessionId, snapshotEvents: () => [], requestHeader: () => undefined, append: () => {} }
    agents.set(sessionId, { id: sessionId, status: 'idle', inbox, followup: deliver(inbox.nextTurn), steer: deliver(inbox.nextStep),
      inject: () => {}, cancel: () => {}, whenIdle: async () => {}, session, ctx: agentCtx })
  }
  const resolveAgent = async (id: string) => agents.has(id) ? { agent: agents.get(id) } : { error: { code: 'session/not-found' } }
  const ctx = new Context()
  const history = { read: async () => ({ events: [] }), [Symbol.asyncDispose]: async () => {} }
  const services = { agents, llm: { resolveCallConfig: async (value: unknown) => value },
    workspaceRegistry: { create: async (cwd: string) => ({ id: cwd }) },
    sessionController: { create, resolveAgent, selectModel: async () => {}, rename: async () => {} },
    sessionPersistence: { flush: async () => {}, open: async () => history }, permissionPresets: { set: () => {} }, subprocess,
    webServer: { host: '127.0.0.1', port: 3082, register: () => () => {} } }
  for (const [name, service] of Object.entries(services)) ctx.reflect.provide(name, service)
  const seed = new Store(join(directory, 'orchestrator.sqlite'))
  seed.saveSettings(SettingsSchema.parse({ sources: {
    gitlab: { enabled: true, config: { url: 'https://gitlab.example.com', project: 'acme/widgets', cli: GLAB, identity: 'dedicated',
      repos: [{ id: 'web', project: 'acme/web' }] } },
    gerrit: { enabled: true, config: { url: 'https://gerrit.example.com', project: 'acme/gerrit-app', credential, identity: 'dedicated',
      repos: [{ id: 'proto', project: 'acme/proto', prepare: 'run-proto-prepare', cleanup: 'run-proto-cleanup' }] } },
  } }))
  seed.close()
  runtime = new Runtime(ctx, testMachine({ stateDir: directory, forge: 'gitlab' }), () => {})
  await runtime.ready
  expect(runtime.configured()).toBe(true)
  runtime.sources.register(gitlabKind); runtime.sources.register(gerritKind)
})

afterEach(() => { vi.restoreAllMocks(); vi.spyOn(Commands.prototype, 'glab').mockResolvedValue(MR as never) })

afterAll(async () => {
  await runtime?.stop()
  api?.stop()
  vi.restoreAllMocks()
  useForgeTexts('github')
  rmSync(directory, { recursive: true, force: true })
})

const run = async (sessionId: string, name: string, args: unknown) => {
  const tool = tools.get(sessionId)?.get(name)
  if (!tool) throw new Error(`Tool ${name} is not registered for ${sessionId}`)
  return await tool.execute(args, { signal: new AbortController().signal }) as Record<string, unknown>
}
const promptOf = (sessionId: string): string => sections.get(sessionId)!({})
const toolNames = (sessionId: string): string[] => [...(tools.get(sessionId)?.keys() ?? [])]
const skillNames = (sessionId: string): string[] => (skills.get(sessionId) ?? []).map(skill => skill.name)
const read = async (sessionId: string, resource: string) => JSON.parse((await run(sessionId, 'orchestrator_read', { resource, offset: 0 })).text as string)

let gerritTicketId = ''
let gitlabTicketId = ''

it('starts the mixed deployment with GitLab primary and the added Gerrit connection', async () => {
  expect(runtime.deployment.forges).toEqual(['gitlab', 'gerrit'])
  expect(runtime.deployment.repos.map(repo => `${repo.id}:${repo.forge}`)).toEqual(['main:gitlab', 'web:gitlab', 'gerrit:gerrit', 'proto:gerrit'])
  // A ticket of each forge, saved before its worker Session is created.
  gerritTicketId = 'tg'
  gitlabTicketId = 'tl'
  runtime.store.tickets.save(ticket(gerritTicketId, { title: 'Fix Gerrit', execution: execution('fix-gerrit', { directory: join(directory, 'work/fix-gerrit-tg'), repoId: 'gerrit' }),
    origin: { triggerId: 'tr_g', triggerIds: ['tr_g'] } }))
  runtime.store.tickets.save(ticket(gitlabTicketId, { title: 'Fix widgets', execution: execution('fix-widgets', { directory: join(directory, 'work/fix-widgets-tl'), repoId: 'web' }),
    origin: { triggerId: 'tr_l', triggerIds: ['tr_l'] } }))
  runtime.store.tickets.save(ticket('tp', { title: 'Proto change', execution: execution('fix-proto', { directory: join(directory, 'work/fix-proto-tp'), repoId: 'proto' }),
    origin: { triggerId: 'tr_p', triggerIds: ['tr_p'] } }))
  await runtime.sessions.ensure(workerSessionId(gerritTicketId), directory, 'Fix Gerrit', 'worker')
  await runtime.sessions.ensure(workerSessionId(gitlabTicketId), directory, 'Fix widgets', 'worker')
})

it('gives the main Session the primary prompt, every active forge\'s skill, and a read grammar of all active forges', async () => {
  const prompt = promptOf(runtime.masterId)
  expect(prompt).toContain('## code hosts')
  expect(prompt).toContain('GitLab, Gerrit')
  expect(prompt).toContain('change_number')
  expect(prompt).toContain('dsh-superagent-gerrit')
  expect(skillNames(runtime.masterId)).toEqual(expect.arrayContaining(['dsh-superagent-gitlab', 'dsh-superagent-gerrit']))
  expect(skillNames(runtime.masterId)).not.toContain('dsh-superagent-github')
  const grammar = tools.get(runtime.masterId)!.get('orchestrator_read')!.parameters.properties.resource!.description!
  expect(grammar).toContain('gitlab/…')
  expect(grammar).toContain('gerrit/…')
  // The main Session reads both forges' originals, through the real Commands: Gerrit over its REST transport, GitLab over glab.
  expect(await read(runtime.masterId, 'gerrit/changes/12')).toMatchObject({ number: 12, project: 'acme/gerrit-app' })
  expect(await read(runtime.masterId, 'gitlab/merge_requests/9')).toMatchObject({ iid: 9, title: 'Fix' })
  // Links carry the Gerrit server's address, as the GitLab links carry GitLab's.
  const link = runtime.links()({ source: 'gerrit', thread: 'gerrit:gerrit:12', address: { kind: 'change', number: '12', project: 'acme/gerrit-app', repo: 'gerrit' } })
  expect(link.url).toBe('https://gerrit.example.com/c/acme/gerrit-app/+/12')
})

it('composes each worker from its repository\'s forge: prompt, skill, tools, report key and read scope', async () => {
  // Gerrit worker: Gerrit prompt, environment, skill and tools; no GitLab wording, skill or tool.
  const gerritPrompt = promptOf(workerSessionId(gerritTicketId))
  const gerritBody = gerritPrompt.split('Execution environment (from this installation')[0]!
  expect(gerritBody).toContain('gerrit_upload')
  expect(gerritBody).not.toContain('mr_number')
  expect(gerritPrompt).not.toContain('## code hosts')
  expect(gerritPrompt).toContain('DSH_SUPERAGENT_GERRIT_URL = "https://gerrit.example.com"')
  expect(gerritPrompt).toContain('DSH_SUPERAGENT_GERRIT_PROJECT = "acme/gerrit-app"')
  expect(gerritPrompt).toContain('DSH_SUPERAGENT_GERRIT_MIRROR = "' + join(directory, 'gerrit-mirrors', 'gerrit.git') + '"')
  expect(gerritPrompt).toContain('DSH_SUPERAGENT_GITLAB_URL = ""')
  expect(skillNames(workerSessionId(gerritTicketId))).toEqual(['dsh-superagent-gerrit'])
  const gerritNames = toolNames(workerSessionId(gerritTicketId))
  expect(gerritNames).toEqual(expect.arrayContaining(['gerrit_upload', 'gerrit_reply', 'gerrit_resolve', 'gerrit_add_reviewer', 'gerrit_request_attention']))
  expect(gerritNames.filter(name => name.startsWith('gitlab_'))).toEqual([])
  const gerritReport = tools.get(workerSessionId(gerritTicketId))!.get('orchestrator_report')!
  expect(Object.keys(gerritReport.parameters.properties)).toContain('change_number')
  expect(Object.keys(gerritReport.parameters.properties)).not.toContain('mr_number')
  const gerritGrammar = tools.get(workerSessionId(gerritTicketId))!.get('orchestrator_read')!.parameters.properties.resource!.description!
  expect(gerritGrammar).toContain('gerrit/…')
  expect(gerritGrammar).not.toContain('gitlab/…')
  // A Gerrit worker reads its own forge's originals and is refused the other forge's.
  expect(await read(workerSessionId(gerritTicketId), 'gerrit/changes/12')).toMatchObject({ number: 12 })
  await expect(read(workerSessionId(gerritTicketId), 'gitlab/merge_requests/9')).rejects.toThrow('Unknown context resource')

  // GitLab worker: the ticket's repository (companion `web`) is GitLab, so GitLab's prompt, skill, tools and read scope.
  const gitlabPrompt = promptOf(workerSessionId(gitlabTicketId))
  const gitlabBody = gitlabPrompt.split('Execution environment (from this installation')[0]!
  expect(gitlabBody).toContain('mr_number')
  expect(gitlabBody).not.toContain('gerrit_upload')
  expect(gitlabPrompt).toContain('DSH_SUPERAGENT_GITLAB_PROJECT = "acme/web"')
  expect(gitlabPrompt).toContain('DSH_SUPERAGENT_GERRIT_URL = ""')
  expect(skillNames(workerSessionId(gitlabTicketId))).toEqual(['dsh-superagent-gitlab'])
  const gitlabNames = toolNames(workerSessionId(gitlabTicketId))
  expect(gitlabNames).toEqual(expect.arrayContaining(['gitlab_reply', 'gitlab_mr_create', 'gitlab_mr_update', 'gitlab_mr_close']))
  expect(gitlabNames.filter(name => name.startsWith('gerrit_'))).toEqual([])
  const gitlabReport = tools.get(workerSessionId(gitlabTicketId))!.get('orchestrator_report')!
  expect(Object.keys(gitlabReport.parameters.properties)).toContain('mr_number')
  expect(Object.keys(gitlabReport.parameters.properties)).not.toContain('change_number')
  const gitlabGrammar = tools.get(workerSessionId(gitlabTicketId))!.get('orchestrator_read')!.parameters.properties.resource!.description!
  expect(gitlabGrammar).toContain('gitlab/…')
  expect(gitlabGrammar).not.toContain('gerrit/…')
  expect(await read(workerSessionId(gitlabTicketId), 'gitlab/web/merge_requests/9')).toMatchObject({ iid: 9 })
  await expect(read(workerSessionId(gitlabTicketId), 'gerrit/changes/12')).rejects.toThrow('Unknown context resource')

  // The runtime ticket environment follows the same filtering.
  const env = Object.fromEntries(runtime.ticketEnvironment(runtime.store.tickets.get(gerritTicketId)!).map(variable => [variable.key, variable.value]))
  expect(env).toMatchObject({ DSH_SUPERAGENT_GERRIT_PROJECT: 'acme/gerrit-app', DSH_SUPERAGENT_GERRIT_TOPIC: 'fix-gerrit',
    DSH_SUPERAGENT_GERRIT_MIRROR: join(directory, 'gerrit-mirrors', 'gerrit.git'), DSH_SUPERAGENT_GITLAB_URL: '', DSH_SUPERAGENT_GITLAB_PROJECT: '' })
})

it('runs a repository\'s own prepare and cleanup commands, and never the primary forge\'s global ones on a Gerrit repository', () => {
  const current = runtime.store.settings()
  runtime.store.saveSettings({ ...current, executor: { ...current.executor, prepare: 'run-gitlab-prepare', cleanup: 'run-gitlab-cleanup' } })
  const internals = runtime as unknown as { prepareCommand(ticket: Ticket): string; cleanupCommand(ticket?: Ticket): string }
  const gitlab = runtime.store.tickets.get(gitlabTicketId)!
  const gerrit = runtime.store.tickets.get(gerritTicketId)!
  const proto = runtime.store.tickets.get('tp')!
  // A GitLab repository of the primary forge runs the global commands as before.
  expect(internals.prepareCommand(gitlab)).toBe('run-gitlab-prepare')
  expect(internals.cleanupCommand(gitlab)).toBe('run-gitlab-cleanup')
  // A Gerrit repository runs its own commands (`proto`), and with none (`gerrit`) neither the global GitLab prepare nor cleanup.
  expect(internals.prepareCommand(proto)).toBe('run-proto-prepare')
  expect(internals.cleanupCommand(proto)).toBe('run-proto-cleanup')
  expect(internals.prepareCommand(gerrit)).toBe('')
  expect(internals.cleanupCommand(gerrit)).toBe('')
  // A directory no ticket names still uses the global cleanup.
  expect(internals.cleanupCommand()).toBe('run-gitlab-cleanup')
})

it('sends a ticket\'s review end notice from its own repository\'s forge, for a single ticket and for a group', () => {
  const gerritEnd = vi.spyOn(gerritForge.review, 'endNotices').mockReturnValue([])
  const gitlabEnd = vi.spyOn(gitlabForge.review, 'endNotices').mockReturnValue([])
  const closed = '2026-09-09T00:00:00Z'
  const endedAssignment = [{ id: 'a1', state: 'ended' as const, createdAt: '2026-09-01T00:00:00Z', endedAt: '2026-09-02T00:00:00Z' }]
  // A single Gerrit ticket: its change merging sends the notice through the Gerrit forge, not the primary GitLab one.
  runtime.store.tickets.save(ticket('t-end-g', { title: 'End Gerrit', assignments: endedAssignment,
    execution: execution('end-gerrit', { directory: join(directory, 'work/end-gerrit'), repoId: 'gerrit' }),
    origin: { triggerId: 'tr_end_g', triggerIds: ['tr_end_g'] }, follows: [{ thread: 'gerrit:gerrit:12', own: true }] }))
  runtime.engine.threadClosed({ source: 'gerrit', id: 'gerrit:12' }, 'merged', closed)
  expect(runtime.store.tickets.get('t-end-g')!.ended?.outcome).toBe('merged')
  expect(gerritEnd).toHaveBeenCalledTimes(1)
  expect(gerritEnd.mock.calls[0]![0].id).toBe('t-end-g')
  expect(gitlabEnd).not.toHaveBeenCalled()

  // A single GitLab ticket: its MR merging sends the notice through GitLab.
  runtime.store.tickets.save(ticket('t-end-l', { title: 'End GitLab', assignments: endedAssignment,
    execution: execution('end-gitlab', { directory: join(directory, 'work/end-gitlab'), repoId: 'main' }),
    origin: { triggerId: 'tr_end_l', triggerIds: ['tr_end_l'] }, follows: [{ thread: 'gitlab:mr:21', own: true }] }))
  runtime.engine.threadClosed({ source: 'gitlab', id: 'mr:21' }, 'merged', closed)
  expect(runtime.store.tickets.get('t-end-l')!.ended?.outcome).toBe('merged')
  expect(gitlabEnd).toHaveBeenCalledTimes(1)
  expect(gitlabEnd.mock.calls[0]![0].id).toBe('t-end-l')
  expect(gerritEnd).toHaveBeenCalledTimes(1)

  // A requirement group spanning both forges: the group's merged notice collects each ticket's sentence from its own forge.
  const group = { id: 'g1', name: 'feat-group', directory: join(directory, 'groups', 'feat-group'), createdAt: closed, updatedAt: closed,
    origin: { triggerId: 'tr_group', triggerIds: ['tr_group'] },
    repos: [{ ticketId: 't-g-l', repoId: 'main', role: 'change' as const }, { ticketId: 't-g-g', repoId: 'gerrit', role: 'change' as const }] }
  runtime.store.groups.save(group)
  runtime.store.tickets.save(ticket('t-g-l', { title: 'Group GitLab', groupId: 'g1', assignments: endedAssignment,
    execution: execution('group-gitlab', { directory: join(directory, 'work/group-gitlab'), repoId: 'main' }),
    origin: { triggerId: 'tr_g_l', triggerIds: ['tr_g_l'] }, follows: [{ thread: 'gitlab:mr:31', own: true }] }))
  runtime.store.tickets.save(ticket('t-g-g', { title: 'Group Gerrit', groupId: 'g1', assignments: endedAssignment,
    execution: execution('group-gerrit', { directory: join(directory, 'work/group-gerrit'), repoId: 'gerrit' }),
    origin: { triggerId: 'tr_g_g', triggerIds: ['tr_g_g'] }, follows: [{ thread: 'gerrit:gerrit:41', own: true }] }))
  runtime.engine.threadClosed({ source: 'gitlab', id: 'mr:31' }, 'merged', closed)
  runtime.engine.threadClosed({ source: 'gerrit', id: 'gerrit:41' }, 'merged', closed)
  expect(runtime.store.groups.get('g1')!.ended?.outcome).toBe('merged')
  // The group's two tickets each asked their own repository's forge, and neither ticket's own single notice was sent.
  expect(gerritEnd).toHaveBeenCalledTimes(2)
  expect(gitlabEnd).toHaveBeenCalledTimes(2)
  expect(gerritEnd.mock.calls.map(call => call[0].id)).toEqual(expect.arrayContaining(['t-end-g', 't-g-g']))
  expect(gitlabEnd.mock.calls.map(call => call[0].id)).toEqual(expect.arrayContaining(['t-end-l', 't-g-l']))
})
