/**
 * A mixed deployment (GitLab primary + an added Gerrit connection): every ticket follows its own repository's forge for its
 * prompt, team-section wording, Source skill, tools, `orchestrator_report` review key, `orchestrator_read` originals and
 * execution environment, while the main Session follows the primary forge, registers every active forge's skill and gets the
 * generated code-hosts note. GitHub's single-forge text is held by tests/github-baseline.spec.ts.
 */
import { afterEach, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { builtInBase, builtInParts, composePrompt, composeSkill, defaultPrompts, multiForgeNote, promptParts, Prompts,
  teamSection } from '../src/app/prompts.ts'
import { forgeTexts, useForgeTexts } from '../src/app/context.ts'
import { environmentOf, type EnvironmentTicket } from '../src/app/execution-environment.ts'
import { resourceGrammar, resourcesOf, type ResourceHost } from '../src/app/resources.ts'
import { groupSection } from '../src/app/sessions.ts'
import { ticketForge, sourceRepoOf, repositoriesPayload, resolveRepos } from '../src/app/repos.ts'
import { MasterAssessor } from '../src/app/assessment.ts'
import { settingsView } from '../src/app/views/settings.ts'
import { testGitlabDeployment, testMixedDeployment } from './fixtures/deployment.ts'
import { ticketCard } from '../src/app/cards.ts'
import { reviewOf } from '../src/forge/review.ts'
import { executorTools, type ExecutorToolsHost } from '../src/app/tools/executor.ts'
import { readTool, type Tool } from '../src/app/tools/tool.ts'
import { readResource } from '../src/app/resources.ts'
import { TextCache } from '../src/app/cache.ts'
import { SettingsSchema } from '../src/policy.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { gitlabKind } from '../src/sources/gitlab.ts'
import { gerritKind } from '../src/sources/gerrit.ts'
import { feishuKind } from '../src/sources/feishu.ts'
import { gitlabForge } from '../src/forge/gitlab.ts'
import { gerritForge } from '../src/forge/gerrit.ts'
import type { ForgeKind } from '../src/forge/types.ts'
import type { Commands } from '../src/infra/commands.ts'
import type { Deployment } from '../src/deployment.ts'
import type { Group, Ticket, Trigger } from '../src/core/index.ts'
import type { Store } from '../src/app/store.ts'
import { ticket, execution, testMixedGerritDeployment } from './fixtures/gerrit.ts'


afterEach(() => { useForgeTexts('github'); vi.restoreAllMocks() })

const MIXED = testMixedGerritDeployment()
const settings = SettingsSchema.parse({})
const gerritTicket = ticket('tg', { title: 'Gerrit change', execution: execution('fix-gerrit', { repoId: 'gerrit', role: 'change' }) })
const protoTicket = ticket('tp', { title: 'Proto read', execution: execution('read-proto', { repoId: 'proto', role: 'context' }) })
const gitlabTicket = ticket('tl', { title: 'GitLab MR', execution: execution('fix-widgets', { repoId: 'web', role: 'change' }) })
const answerTicket = ticket('ta', { title: 'Answer', execution: execution('answer-q', { repoId: 'gerrit', role: 'change' }),
  mandate: { strength: 'explicit', policyVersion: '', basis: { via: 'listed' }, actor: { source: 'gerrit', id: 'alice' }, scope: '', answer: true } })

/** A Store-like stub for `Prompts`: no saved prompt revisions, so `current()` reads built-in defaults, and the given settings. */
const promptsOf = () => new Prompts({ get: () => undefined, set: () => {}, keys: () => [], atomic: <T>(work: () => T) => work(),
  settings: () => settings } as never, () => 100_000, () => [], () => false,
{ forges: () => ['gitlab', 'gerrit'], forgeOf: item => ticketForge(MIXED, item) })

it('resolves a ticket\'s forge and a Gerrit trigger\'s source repository', () => {
  expect(ticketForge(MIXED, gerritTicket)).toBe('gerrit')
  expect(ticketForge(MIXED, gitlabTicket)).toBe('gitlab')
  expect(ticketForge(MIXED, ticket('t-main', { execution: execution('fix', { repoId: 'main' }) }))).toBe('gitlab')
  // A ticket without an execution block works on `main`, the primary forge's repository.
  expect(ticketForge(MIXED, ticket('t-none'))).toBe('gitlab')
  const trigger = (source: string, meta: Record<string, unknown>, address: Record<string, string> = {}): Trigger => ({ id: 'tr_1', source,
    threads: [{ source, id: '1' }], actor: { source, id: 'alice' }, human: true, at: '2026-01-01T00:00:00Z', text: 'x', meta,
    channel: { source, thread: '1', address } })
  expect(sourceRepoOf(trigger('gerrit', { repoId: 'gerrit' }))).toBe('gerrit')
  expect(sourceRepoOf(trigger('gerrit', { repoId: 'proto' }))).toBe('proto')
  expect(sourceRepoOf(trigger('gerrit', {}, { repo: 'proto' }))).toBe('proto')
  expect(sourceRepoOf(trigger('gerrit', {}))).toBe('main')
  expect(sourceRepoOf(trigger('feishu', {}))).toBeUndefined()
})

it('offers the whole repository catalog with only `main` primary, and binds a Gerrit trigger to its own repository', () => {
  const trigger = { id: 'tr_g', source: 'gerrit', threads: [{ source: 'gerrit', id: 'gerrit:gerrit:12' }],
    actor: { source: 'gerrit', id: 'alice' }, human: true, at: '2026-09-09T00:00:00Z', text: 'x', meta: { repoId: 'gerrit', changeNumber: 12 } } as Trigger
  const payload = repositoriesPayload(MIXED.repos, sourceRepoOf(trigger))
  expect(payload.source_repo).toBe('gerrit')
  expect(payload.repositories!.map(repo => [repo.id, repo.forge, repo.primary])).toEqual([
    ['main', 'gitlab', true], ['web', 'gitlab', false], ['gerrit', 'gerrit', false], ['proto', 'gerrit', false]])
  expect(payload.repositories!.find(repo => repo.id === 'gerrit')).not.toHaveProperty('target_branch')
  // A configured Gerrit target branch is part of the catalog; repositories without one omit it.
  const targeted = repositoriesPayload(MIXED.repos.map(repo => repo.id === 'gerrit' ? { ...repo, targetBranch: 'feat/i18n' } : repo), 'gerrit')
  expect(targeted.repositories!.find(repo => repo.id === 'gerrit')).toMatchObject({ target_branch: 'feat/i18n' })
  expect(targeted.repositories!.find(repo => repo.id === 'proto')).not.toHaveProperty('target_branch')
  // Without a declared repository, a Gerrit trigger's accept becomes a change ticket in the Gerrit repository, not `main`.
  expect(resolveRepos(MIXED, undefined, sourceRepoOf(trigger))).toEqual([{ id: 'gerrit', role: 'change' }])
  expect(resolveRepos(MIXED, [{ repo_id: 'main', role: 'context' }, { repo_id: 'gerrit', role: 'change' }], sourceRepoOf(trigger)))
    .toEqual([{ id: 'gerrit', role: 'change' }, { id: 'main', role: 'context' }])
})

it('reads a Gerrit repository through Gerrit during an assessment, not through the primary forge', async () => {
  const readPath = vi.fn(async (_schema: unknown, _method: string, path: string) => {
    if (path.startsWith('projects/acme%2Fgerrit-app/')) return { content: Buffer.from('export const value = 1\n').toString('base64') }
    if (path.startsWith('projects/acme%2Fproto/')) return { content: Buffer.from('export const proto = 2\n').toString('base64') }
    throw new Error(`unexpected Gerrit read ${path}`)
  })
  const commands = { deployment: MIXED, withRepo: () => commands, withSignal: () => commands, gerrit: readPath } as unknown as Commands
  const trigger = { id: 'tr_g', source: 'gerrit', threads: [{ source: 'gerrit', id: 'gerrit:gerrit:12' }],
    actor: { source: 'gerrit', id: 'alice' }, human: true, at: '2026-09-09T00:00:00Z', text: 'x', meta: { repoId: 'gerrit', changeNumber: 12 } } as Trigger
  const candidate = { evalId: 'e1', strength: 'inferred' as const, triggers: [trigger], tickets: [], policyVersion: '' }
  const assessor = new MasterAssessor({
    engine: { candidate: (id: string) => id === trigger.id ? candidate : undefined, candidateDelivered: () => {}, decide: () => { throw new Error('not decided') } },
    commands, deployment: MIXED, effects: { enqueue: () => {}, handle: () => {} }, settings: () => settings, paused: () => false,
    threadContext: () => undefined, deliver: async () => {}, candidateCard: async () => ({}),
  } as never)
  const read = await assessor.read({} as never, { trigger_id: trigger.id, resource: 'file', path: 'src/render.ts', offset: 0 }, new AbortController().signal)
  expect(read).toMatchObject({ resource: 'file', text: 'export const value = 1\n' })
  expect(readPath.mock.calls[0]![2]).toBe('projects/acme%2Fgerrit-app/branches/main/files/src%2Frender.ts/content')
  // A read naming the companion repository resolves that Gerrit project.
  const proto = await assessor.read({} as never, { trigger_id: trigger.id, resource: 'file', path: 'src/p.ts', repo: 'proto', offset: 0 }, new AbortController().signal)
  expect(proto).toMatchObject({ text: 'export const proto = 2\n' })
  expect(readPath.mock.calls[1]![2]).toBe('projects/acme%2Fproto/branches/main/files/src%2Fp.ts/content')
})

it('gives the main Session the primary prompt, every active forge\'s skill and the generated code-hosts note', () => {
  useForgeTexts('gitlab')
  const config = defaultPrompts()
  const prompts = promptsOf()
  const main = prompts.compose(config, 'orchestrator')
  // The primary (GitLab) wording stays, with the generated note after the role prompt.
  expect(main).toContain('## code hosts')
  expect(main).toContain('GitLab, Gerrit')
  expect(main).toContain('change_number')
  expect(main).toContain('dsh-superagent-gerrit')
  expect(main).toContain(forgeTexts('gitlab').teamDefaults.communication)
  expect(main.indexOf('## code hosts')).toBeLessThan(main.indexOf('## Ticket scope'))
  // The main Session registers the primary's and the added forge's skill, and no other forge's.
  const skills = prompts.skills(config, undefined, true)
  expect(skills.map(([name]) => name)).toEqual(['gitlab', 'gerrit'])
  expect(skills[0]![1]).toContain('mr_number')
  expect(skills[1]![1]).toContain('gerrit_upload')
  // A single-forge deployment gets no note and only its own skill.
  expect(multiForgeNote(['gitlab'])).toContain('GitLab')
  const parts = promptParts(config, 'orchestrator', 'env', undefined, 'gitlab', multiForgeNote(['gitlab', 'gerrit']))
  expect(parts.find(part => part.name === 'runtime/forges')!.text).toContain('## code hosts')
  // The preview shows the same main prompt as the composed one.
  expect(prompts.preview(config).orchestrator).toBe(main)
})

it('composes each worker from its repository\'s forge, its own skill, and the team\'s text or the forge\'s default', () => {
  useForgeTexts('gitlab')
  const config = defaultPrompts()
  const prompts = promptsOf()
  expect(prompts.forgeOf(gerritTicket)).toBe('gerrit')
  expect(prompts.forgeOf(gitlabTicket)).toBe('gitlab')
  expect(prompts.forgeOf(ticket('t-none'))).toBe('gitlab')

  const gerrit = prompts.compose(config, 'worker', [], 'gerrit')
  expect(gerrit).toContain('gerrit_upload')
  expect(gerrit).not.toContain('mr_number')
  expect(gerrit).not.toContain('## code hosts')
  // The stored team sections still hold GitLab's default text; the Gerrit worker gets Gerrit's defaults.
  expect(gerrit).toContain(forgeTexts('gerrit').teamDefaults.delivery)
  expect(gerrit).not.toContain(forgeTexts('gitlab').teamDefaults.delivery)
  const gitlab = prompts.compose(config, 'worker', [], 'gitlab')
  expect(gitlab).toContain('mr_number')
  expect(gitlab).not.toContain('gerrit_upload')
  expect(gitlab).toContain(forgeTexts('gitlab').teamDefaults.delivery)
  // A team edit in a section is kept for every forge.
  const custom = { ...config, delivery: 'Ship it our way.' }
  for (const forge of ['gitlab', 'gerrit'] as const) expect(prompts.compose(custom, 'worker', [], forge)).toContain('Ship it our way.')
  expect(teamSection(config, 'delivery', 'gerrit')).toBe(forgeTexts('gerrit').teamDefaults.delivery)

  // A worker registers only its repository's forge skill.
  expect(prompts.skills(config, 'gerrit').map(([name]) => name)).toEqual(['gerrit'])
  expect(prompts.skills(config, 'gitlab').map(([name]) => name)).toEqual(['gitlab'])
  expect(composeSkill(config, 'gerrit', 'gerrit')).toContain('gerrit_upload')
  expect(composeSkill(config, 'gitlab', 'gitlab')).toContain('mr_number')
  expect(composeSkill(config, 'gerrit', 'gitlab')).toBe('')
  // Built-in defaults, parts and the standalone composer follow the requested forge too.
  expect(defaultPrompts('gerrit')).toEqual({ ...forgeTexts('gerrit').teamDefaults, skills: {} })
  expect(Object.keys(builtInParts('gerrit'))).toContain('skill/gerrit')
  expect(Object.keys(builtInParts('gerrit'))).not.toContain('skill/gitlab')
  const direct = composePrompt(config, 'worker', 'env', undefined, 'gerrit')
  expect(direct).toContain('gerrit_upload')
  expect(direct).not.toContain('mr_number')
})

it('applies a built-in part override on the forge whose built-in text it was edited from, and forge-neutral overrides everywhere', () => {
  useForgeTexts('gitlab')
  const config = defaultPrompts()
  const prompts = promptsOf()
  const gitlabWorkerPart = builtInParts('gitlab')['runtime/worker']!.text
  const sharedPart = builtInParts('gitlab')['runtime/shared']!.text
  const edited = { ...config, overrides: {
    'runtime/worker': { text: `${gitlabWorkerPart}\nTeam GitLab worker note.`, base: builtInBase(gitlabWorkerPart) },
    'runtime/shared': { text: `${sharedPart}\nTeam shared note.`, base: builtInBase(sharedPart) },
  } }
  expect(prompts.compose(edited, 'worker', [], 'gitlab')).toContain('Team GitLab worker note.')
  const gerrit = prompts.compose(edited, 'worker', [], 'gerrit')
  // The GitLab-text override does not replace Gerrit's worker text; the shared override does apply to both.
  expect(gerrit).not.toContain('Team GitLab worker note.')
  expect(gerrit).toContain(forgeTexts('gerrit').workerPrompt)
  expect(gerrit).toContain('Team shared note.')
})

it('lists and serves the originals of every selected forge', () => {
  expect(resourcesOf('gerrit').map(resource => resource.name)).toContain('gerrit/…')
  expect(resourcesOf('gerrit').map(resource => resource.name)).not.toContain('gitlab/…')
  expect(resourcesOf(['gitlab', 'gerrit']).map(resource => resource.name)).toEqual(expect.arrayContaining(['gitlab/…', 'gerrit/…']))
  expect(resourceGrammar(false, ['gitlab', 'gerrit'])).toContain('gerrit/…')
  expect(resourceGrammar(false, ['gitlab', 'gerrit'])).toContain('gitlab/…')
  expect(resourceGrammar(true, 'gerrit')).toContain('gerrit/…')
  expect(resourceGrammar(true, 'gerrit')).not.toContain('gitlab/…')
})

const MR = { iid: 9, title: 'Fix', description: 'Body', state: 'opened', web_url: 'https://gitlab.example.com/acme/widgets/-/merge_requests/9',
  author: { username: 'alice' }, created_at: '2026-09-09T00:00:00Z', updated_at: '2026-09-09T00:00:00Z',
  source_branch: 'feat', target_branch: 'main', draft: false, labels: [] }
const CHANGE = { _number: 12, project: 'acme/gerrit-app', branch: 'main', subject: 'Fix the margin', status: 'NEW', change_id: 'I12',
  current_revision: 'abc1234', messages: [], labels: {} }

/** Commands answering a GitLab MR read and a Gerrit change read from fixture payloads, scoped to the deployment. */
function stubCommands(deployment: Deployment): Commands {
  const commands = {
    deployment,
    withRepo: () => commands,
    withSignal: () => commands,
    gitlab: async <T>(schema: z.ZodType<T>, path: string): Promise<T> => {
      if (path === 'merge_requests/9') return schema.parse(MR)
      throw new Error(`unexpected GitLab read ${path}`)
    },
    gerrit: async <T>(schema: z.ZodType<T>, _method: string, path: string): Promise<T> => {
      const change = { ...CHANGE, _number: /~([1-9]\d*)/.exec(path)?.[1] ? Number(/~([1-9]\d*)/.exec(path)![1]) : 12 }
      if (path.startsWith('changes/')) return schema.parse(change)
      throw new Error(`unexpected Gerrit read ${path}`)
    },
  }
  return commands as unknown as Commands
}

function resourceHost(commands: Commands, forges: readonly ForgeKind[]): ResourceHost {
  return { store: {} as never, pages: new TextCache(100_000), prompts: {} as never, commands, forge: 'gitlab', forges,
    masterId: 'master', context: {} as never, promptVersion: () => ({}) as never, mayRead: () => true, feishuPageSize: () => 20,
    sourceLink: async () => ({}) } as unknown as ResourceHost
}

interface HostOptions { tickets?: readonly Ticket[]; resources?: ResourceHost; commands?: Commands }
/** An ExecutorToolsHost of the mixed deployment: the GitLab forge is primary, Gerrit is the added connection. */
function toolsHost(tickets: readonly Ticket[] = [], options: HostOptions = {}): ExecutorToolsHost {
  const byId = new Map(tickets.map(item => [item.id, item]))
  const commands = options.commands ?? stubCommands(MIXED)
  const resources = options.resources ?? resourceHost(commands, ['gitlab', 'gerrit'])
  const contexts = { gitlab: { deployment: MIXED } as never, gerrit: { deployment: MIXED } as never }
  return {
    engine: { report: (_ticketId: string, _report: unknown) => byId.get(_ticketId)! } as never,
    store: { tickets: { get: (id: string) => byId.get(id) }, triggers: { get: () => undefined }, replyStatus: () => 'sent',
      atomic: <T>(work: () => T) => work(), settings: () => settings, groups: { get: () => undefined } },
    sessions: { relay: vi.fn(), notify: vi.fn(), selectModel: vi.fn() },
    resources,
    forge: gitlabForge,
    forgeContext: contexts.gitlab,
    forgeFor: (kind: ForgeKind) => kind === 'gerrit' ? gerritForge : gitlabForge,
    forgeContextFor: (kind: ForgeKind) => kind === 'gerrit' ? contexts.gerrit : contexts.gitlab,
    sources: { threadProblem: () => undefined },
    sendReplies: async () => {},
  } as unknown as ExecutorToolsHost
}
const runTool = async (tools: readonly Tool[], name: string, args: unknown): Promise<Record<string, unknown>> => {
  const found = tools.find(item => item.name === name)
  if (!found) throw new Error(`No tool ${name}`)
  return await found.execute(found.schema.parse(args), new AbortController().signal) as Record<string, unknown>
}
const schemaProperties = (tool: Tool): string[] => Object.keys((z.toJSONSchema(tool.schema) as unknown as { properties: Record<string, unknown> }).properties)
const propertyDescription = (tool: Tool, property: string): string => {
  const schema = z.toJSONSchema(tool.schema) as unknown as { properties?: Record<string, { description?: string }> }
  return schema.properties?.[property]?.description ?? ''
}

it('registers the ticket forge\'s tools, report review key, thread examples and resource grammar', () => {
  const gerritTools = executorTools(toolsHost([gerritTicket]), gerritTicket)
  const names = gerritTools.map(item => item.name)
  expect(names).toEqual(expect.arrayContaining(['gerrit_upload', 'gerrit_reply', 'gerrit_resolve', 'gerrit_add_reviewer', 'gerrit_request_attention']))
  expect(names.filter(name => name.startsWith('gitlab_'))).toEqual([])
  expect(schemaProperties(gerritTools.find(item => item.name === 'orchestrator_report')!)).toEqual(expect.arrayContaining(['change_number']))
  expect(schemaProperties(gerritTools.find(item => item.name === 'orchestrator_report')!)).not.toContain('mr_number')
  expect(JSON.stringify(z.toJSONSchema(gerritTools.find(item => item.name === 'orchestrator_thread_follow')!.schema))).toContain('gerrit:<number>')
  const gerritRead = gerritTools.find(item => item.name === 'orchestrator_read')!
  expect(JSON.stringify(z.toJSONSchema(gerritRead.schema))).toContain('gerrit/…')
  expect(JSON.stringify(z.toJSONSchema(gerritRead.schema))).not.toContain('gitlab/…')

  const gitlabTools = executorTools(toolsHost([gitlabTicket]), gitlabTicket)
  const gitlabNames = gitlabTools.map(item => item.name)
  expect(gitlabNames).toEqual(expect.arrayContaining(['gitlab_reply', 'gitlab_resolve', 'gitlab_mr_create', 'gitlab_mr_update', 'gitlab_mr_close', 'gitlab_upload', 'gitlab_job_retry']))
  expect(gitlabNames.filter(name => name.startsWith('gerrit_'))).toEqual([])
  expect(schemaProperties(gitlabTools.find(item => item.name === 'orchestrator_report')!)).toEqual(expect.arrayContaining(['mr_number']))
  expect(schemaProperties(gitlabTools.find(item => item.name === 'orchestrator_report')!)).not.toContain('change_number')
  expect(propertyDescription(gitlabTools.find(item => item.name === 'orchestrator_thread_follow')!, 'thread')).toContain('gitlab:mr:<iid>')
  const gitlabRead = gitlabTools.find(item => item.name === 'orchestrator_read')!
  expect(JSON.stringify(z.toJSONSchema(gitlabRead.schema))).toContain('gitlab/…')
  expect(JSON.stringify(z.toJSONSchema(gitlabRead.schema))).not.toContain('gerrit/…')
})

it('reports a review through the ticket repository\'s forge only', async () => {
  const gerritRead = vi.spyOn(gerritForge.review, 'read').mockResolvedValue({} as never)
  const gerritClaim = vi.spyOn(gerritForge.review, 'claim').mockReturnValue(undefined)
  const gitlabRead = vi.spyOn(gitlabForge.review, 'read').mockResolvedValue({} as never)
  const gitlabClaim = vi.spyOn(gitlabForge.review, 'claim').mockReturnValue(undefined)
  const gerritReport = vi.fn((_id: string, _report: unknown) => ({ ...gerritTicket, report: _report }))
  const gitlabReport = vi.fn((_id: string, _report: unknown) => ({ ...gitlabTicket, report: _report }))
  const host = (tickets: readonly Ticket[], report: typeof gerritReport): ExecutorToolsHost => {
    const base = toolsHost(tickets)
    return { ...base, engine: { report } as never } as ExecutorToolsHost
  }
  const run = async (tools: readonly Tool[], args: Record<string, unknown>) => runTool(tools, 'orchestrator_report', args)

  const gerritTools = executorTools(host([gerritTicket], gerritReport), gerritTicket)
  await run(gerritTools, { state: 'ready', summary: 'Uploaded change 12', change_number: 12 })
  expect(gerritRead).toHaveBeenCalledTimes(1)
  expect(gerritRead.mock.calls[0]![0]).toMatchObject({ deployment: MIXED })
  expect(gerritRead.mock.calls[0]![1]).toMatchObject({ id: 'gerrit', project: 'acme/gerrit-app' })
  expect(gerritRead.mock.calls[0]![2]).toBe(12)
  expect(gerritClaim).toHaveBeenCalledWith(gerritRead.mock.calls[0]![0], 'tg', {})
  expect(gerritReport).toHaveBeenCalledWith('tg', expect.objectContaining({ state: 'ready', summary: 'Uploaded change 12' }))
  expect(gitlabRead).not.toHaveBeenCalled()
  expect(gitlabClaim).not.toHaveBeenCalled()

  const gitlabTools = executorTools(host([gitlabTicket], gitlabReport), gitlabTicket)
  await run(gitlabTools, { state: 'ready', summary: 'Opened MR', mr_number: 9 })
  expect(gitlabRead).toHaveBeenCalledTimes(1)
  // The review lives in the ticket's own repository (`web`), not the primary `main`.
  expect(gitlabRead.mock.calls[0]![1]).toMatchObject({ id: 'web', project: 'acme/web' })
  expect(gitlabRead.mock.calls[0]![2]).toBe(9)
  expect(gitlabClaim).toHaveBeenCalledWith(gitlabRead.mock.calls[0]![0], 'tl', {})
  expect(gerritRead).toHaveBeenCalledTimes(1)
  // The other forge's key is not a report parameter of this ticket.
  expect(() => gitlabTools.find(item => item.name === 'orchestrator_report')!.schema.parse({ state: 'ready', summary: 'x', change_number: 12 })).toThrow()
})

it('reads only the ticket\'s own forge originals from a worker, and both active forges from the main Session', async () => {
  const commands = stubCommands(MIXED)
  const resources = resourceHost(commands, ['gitlab', 'gerrit'])
  const read = async (tools: readonly Tool[], resource: string) => JSON.parse((await runTool(tools, 'orchestrator_read', { resource })).text as string)

  // A Gerrit worker reads `gerrit/…` and is refused `gitlab/…`, even though the host serves both for the main Session.
  const gerritWorker = executorTools(toolsHost([gerritTicket], { resources, commands }), gerritTicket)
  await expect(runTool(gerritWorker, 'orchestrator_read', { resource: 'gitlab/merge_requests/9' })).rejects.toThrow('Unknown context resource')
  expect(await read(gerritWorker, 'gerrit/changes/12')).toMatchObject({ number: 12, project: 'acme/gerrit-app' })

  // A GitLab worker reads `gitlab/…` and is refused `gerrit/…`.
  const gitlabWorker = executorTools(toolsHost([gitlabTicket], { resources, commands }), gitlabTicket)
  await expect(runTool(gitlabWorker, 'orchestrator_read', { resource: 'gerrit/changes/12' })).rejects.toThrow('Unknown context resource')
  expect(await read(gitlabWorker, 'gitlab/web/merge_requests/9')).toMatchObject({ iid: 9, title: 'Fix' })

  // The main Session's reader serves every active forge, and resolves each prefix to its own forge.
  const mainRead = async (resource: string) => JSON.parse((await runTool(mainToolsFor(resources), 'orchestrator_read', { resource })).text as string)
  expect(await mainRead('gerrit/changes/12')).toMatchObject({ number: 12 })
  expect(await mainRead('gitlab/merge_requests/9')).toMatchObject({ iid: 9 })
})

/** The main Session's `orchestrator_read`: all active forges, no ticket scope. */
function mainToolsFor(resources: ResourceHost): Tool[] {
  return [readTool('Read one page of a resource.', false,
    (resource, offset, limit, signal, forges) => readResource(resources, resource, offset, limit, undefined, signal, forges),
    resources.forges ?? resources.forge)]
}

it('emits a forge\'s variables only for its own repositories\' tickets, and the primary\'s for no ticket', () => {
  const sources = new SourceRegistry(() => settings)
  sources.register(gitlabKind); sources.register(gerritKind); sources.register(feishuKind)
  const values = (ticketInput?: EnvironmentTicket, trigger?: Trigger) => Object.fromEntries(environmentOf({ deployment: MIXED, sources, settings,
    ...ticketInput ? { ticket: ticketInput } : {}, ...trigger ? { trigger } : {} }).map(variable => [variable.key, variable.value]))
  const gerritTrigger = { id: 'tr_g', source: 'gerrit', threads: [{ source: 'gerrit', id: 'gerrit:gerrit:12' }],
    actor: { source: 'gerrit', id: 'alice' }, human: true, at: '2026-09-09T00:00:00Z', text: 'x',
    meta: { repoId: 'gerrit', project: 'acme/gerrit-app', changeNumber: 12 } } as Trigger

  // A Gerrit ticket: GitLab variables are blank, Gerrit variables describe its repository, topic and source change.
  const gerrit = values({ id: 'tg', name: 'fix-gerrit', directory: '/w/fix-gerrit', repoId: 'gerrit', role: 'change',
    group: { id: 'g1', name: 'feat-group', directory: '/w/groups/feat-group' } }, gerritTrigger)
  for (const key of ['DSH_SUPERAGENT_GITLAB_URL', 'DSH_SUPERAGENT_GITLAB_PROJECT', 'DSH_SUPERAGENT_GITLAB_PROJECT_ID',
    'DSH_SUPERAGENT_GITLAB_ACCOUNT', 'DSH_SUPERAGENT_GITLAB_IDENTITY', 'DSH_SUPERAGENT_GITLAB_TRIGGER', 'DSH_SUPERAGENT_GITLAB_COMMIT_EMAIL',
    'DSH_SUPERAGENT_GITLAB_MR_IID', 'DSH_SUPERAGENT_GITLAB_MR_HEAD']) expect(gerrit[key], key).toBe('')
  expect(gerrit).toMatchObject({ DSH_SUPERAGENT_REPO_ID: 'gerrit', DSH_SUPERAGENT_REPO_ROLE: 'change', DSH_SUPERAGENT_REPO_PROJECT: 'acme/gerrit-app',
    DSH_SUPERAGENT_GERRIT_URL: 'https://gerrit.example.com', DSH_SUPERAGENT_GERRIT_PROJECT: 'acme/gerrit-app',
    DSH_SUPERAGENT_GERRIT_ACCOUNT: 'agent-bot', DSH_SUPERAGENT_GERRIT_IDENTITY: 'dedicated', DSH_SUPERAGENT_GERRIT_TRIGGER: '',
    DSH_SUPERAGENT_GERRIT_COMMIT_EMAIL: 'agent-bot@example.com', DSH_SUPERAGENT_GERRIT_CHANGE: '12',
    DSH_SUPERAGENT_GERRIT_CHANGE_URL: 'https://gerrit.example.com/c/acme/gerrit-app/+/12',
    // A group ticket's topic is the group name; the mirror is the host's local mirror of its repository.
    DSH_SUPERAGENT_GERRIT_TOPIC: 'feat-group',
    DSH_SUPERAGENT_GERRIT_MIRROR: `${MIXED.stateDir}/gerrit-mirrors/gerrit.git`, DSH_SUPERAGENT_GROUP_NAME: 'feat-group' })

  // A Gerrit companion ticket without a group: topic is its short name, mirror follows its repository.
  const proto = values({ id: 'tp', name: 'read-proto', directory: '/w/read-proto', repoId: 'proto', role: 'context' })
  expect(proto).toMatchObject({ DSH_SUPERAGENT_GITLAB_PROJECT: '', DSH_SUPERAGENT_GERRIT_PROJECT: 'acme/proto',
    DSH_SUPERAGENT_GERRIT_TOPIC: 'read-proto', DSH_SUPERAGENT_GERRIT_MIRROR: `${MIXED.stateDir}/gerrit-mirrors/proto.git` })
  expect(proto.DSH_SUPERAGENT_GERRIT_CHANGE).toBe('')

  // A GitLab ticket: Gerrit variables are blank, GitLab variables name its own repository (the companion `web`).
  const gitlab = values({ id: 'tl', name: 'fix-widgets', directory: '/w/fix-widgets', repoId: 'web', role: 'change' })
  for (const key of ['DSH_SUPERAGENT_GERRIT_URL', 'DSH_SUPERAGENT_GERRIT_PROJECT', 'DSH_SUPERAGENT_GERRIT_ACCOUNT',
    'DSH_SUPERAGENT_GERRIT_IDENTITY', 'DSH_SUPERAGENT_GERRIT_TRIGGER', 'DSH_SUPERAGENT_GERRIT_COMMIT_EMAIL', 'DSH_SUPERAGENT_GERRIT_CHANGE',
    'DSH_SUPERAGENT_GERRIT_CHANGE_URL', 'DSH_SUPERAGENT_GERRIT_TOPIC', 'DSH_SUPERAGENT_GERRIT_MIRROR']) expect(gitlab[key], key).toBe('')
  expect(gitlab).toMatchObject({ DSH_SUPERAGENT_GITLAB_URL: 'https://gitlab.example.com', DSH_SUPERAGENT_GITLAB_PROJECT: 'acme/web',
    DSH_SUPERAGENT_GITLAB_PROJECT_ID: '43', DSH_SUPERAGENT_GITLAB_ACCOUNT: 'gitlab-bot', DSH_SUPERAGENT_GITLAB_IDENTITY: 'dedicated',
    DSH_SUPERAGENT_GITLAB_COMMIT_EMAIL: 'gitlab-bot@example.com', DSH_SUPERAGENT_REPO_ID: 'web' })

  // Deployment-wide (no ticket): the primary forge's variables stay, the added forge's stay blank.
  const wide = values()
  expect(wide.DSH_SUPERAGENT_GITLAB_URL).toBe('https://gitlab.example.com')
  expect(wide.DSH_SUPERAGENT_GITLAB_PROJECT).toBe('acme/widgets')
  expect(wide.DSH_SUPERAGENT_GERRIT_URL).toBe('')
  expect(wide.DSH_SUPERAGENT_GERRIT_PROJECT).toBe('')
})

it('names a group ticket\'s role in words of its own forge', () => {
  const group: Group = { id: 'g1', name: 'feat-group', directory: '/w/groups/feat-group', createdAt: '2026-09-09T00:00:00Z',
    updatedAt: '2026-09-09T00:00:00Z', origin: { triggerId: 'tr_1', triggerIds: ['tr_1'] },
    repos: [{ ticketId: gitlabTicket.id, repoId: 'main', role: 'change' }, { ticketId: gerritTicket.id, repoId: 'gerrit', role: 'change' },
      { ticketId: protoTicket.id, repoId: 'proto', role: 'context' }, { ticketId: answerTicket.id, repoId: 'gerrit', role: 'change' }] }
  const members = new Map<string, Ticket>([[gitlabTicket.id, { ...gitlabTicket, groupId: 'g1' }], [gerritTicket.id, { ...gerritTicket, groupId: 'g1' }],
    [protoTicket.id, { ...protoTicket, groupId: 'g1' }], [answerTicket.id, { ...answerTicket, groupId: 'g1' }]])
  const store = { groups: { get: (id: string) => id === 'g1' ? group : undefined }, tickets: { get: (id: string) => members.get(id) } } as unknown as Pick<Store, 'groups' | 'tickets'>
  const gerrit = groupSection(store, members.get(gerritTicket.id)!, 'gerrit')
  expect(gerrit).toContain('Change role: edit this repository, upload its change with gerrit_upload (never git push)')
  expect(gerrit).not.toContain('push your branch')
  expect(gerrit).toContain('Repository: gerrit, role: change')
  expect(gerrit).toContain(`directory ${gitlabTicket.execution!.directory}`)
  // A context ticket replies on its changes and neither pushes nor uploads; an answer ticket uploads nothing.
  const context = groupSection(store, members.get(protoTicket.id)!, 'gerrit')
  expect(context).toContain('Context role: read this repository for reference and communicate findings; you may reply on its changes with the gerrit_* tools, but never push or upload a change.')
  expect(context).not.toContain('gerrit_upload')
  const answer = groupSection(store, members.get(answerTicket.id)!, 'gerrit')
  expect(answer).toContain('Answer role: research and answer read-only; never push or upload a change.')
  // GitLab keeps the branch-pushing wording, with no Gerrit tool named.
  const gitlab = groupSection(store, members.get(gitlabTicket.id)!, 'gitlab')
  expect(gitlab).toContain('Change role: edit this repository, push your branch, open or bind its review, and report it.')
  expect(gitlab).not.toContain('gerrit_upload')
})

it('tells the panel to restart the plugin when either forge\'s setup field changes in a mixed deployment', () => {
  const sources = new SourceRegistry(() => settings)
  sources.register(gitlabKind); sources.register(gerritKind)
  const store = { settings: () => settings, blockRevision: () => 0, get: () => undefined } as never
  const mixedView = settingsView(store, sources, {}, { deployment: MIXED }, '/tmp', 'gitlab')
  const mixedGerrit = mixedView.sources.find(source => source.id === 'gerrit')!
  const mixedGitlab = mixedView.sources.find(source => source.id === 'gitlab')!
  expect(mixedGerrit.restarts).toEqual(expect.arrayContaining(['url', 'project', 'credential', 'identity', 'trigger', 'repos']))
  expect(mixedGitlab.restarts).toEqual(expect.arrayContaining(['url', 'project', 'cli', 'identity', 'repos']))
  // A GitLab-only deployment has no Gerrit connection, so its panel does not mark Gerrit's fields as setup-read.
  const gitlabOnly = testGitlabDeployment()
  const single = settingsView(store, sources, {}, { deployment: gitlabOnly }, '/tmp', 'gitlab')
  expect(single.sources.find(source => source.id === 'gerrit')!.restarts).toEqual([])
})

it('names a Gerrit change\'s review as change_number on cards, and leaves each forge\'s thread shape to its Source', () => {
  expect(reviewOf({ follows: [{ thread: 'gerrit:12', own: false }] })).toEqual({ change_number: 12 })
  expect(reviewOf({ follows: [{ thread: 'gerrit:gerrit:12', own: false }] })).toEqual({ change_number: 12 })
  expect(reviewOf({ follows: [{ thread: 'gerrit:proto:7', own: false }] })).toEqual({ change_number: 7 })
  expect(reviewOf({ follows: [{ thread: 'gitlab:mr:9', own: false }] })).toEqual({ mr_number: 9 })
  expect(reviewOf({ follows: [{ thread: 'gitlab:web:mr:7', own: false }] })).toEqual({ mr_number: 7 })
  expect(reviewOf({ follows: [{ thread: 'github:12', own: false }] })).toEqual({ pr_number: 12 })
  expect(reviewOf({ follows: [{ thread: 'feishu:oc_team:om_1', own: false }] })).toEqual({})
  // The open review wins over an older closed one, and a closed Gerrit change still names its number.
  expect(reviewOf({ follows: [{ thread: 'gerrit:gerrit:12', own: true, closed: { at: '2026-09-09T00:00:00Z', outcome: 'merged' } },
    { thread: 'gerrit:proto:7', own: true }] })).toEqual({ change_number: 7 })
  expect(ticketCard(ticket('tg', { execution: execution('fix-gerrit', { repoId: 'gerrit' }), follows: [{ thread: 'gerrit:gerrit:12', own: true }] })))
    .toMatchObject({ change_number: 12 })
  expect(ticketCard(ticket('tl', { execution: execution('fix-widgets', { repoId: 'web' }), follows: [{ thread: 'gitlab:web:mr:7', own: true }] })))
    .toMatchObject({ mr_number: 7 })
})
