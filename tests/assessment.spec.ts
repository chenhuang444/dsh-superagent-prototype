/** Main-session assessor per-eval state and context loading. */
import { expect, it, vi } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { AssessmentSchema, EvalReadSchema, MasterAssessor, type AssessorHost } from '../src/app/assessment.ts'
import { mainAdmissionPolicy } from '../src/app/context.ts'
import { repositoriesPayload, resolveRepos, sourceRepoOf } from '../src/app/repos.ts'
import { Engine, MemoryRepositories, type Executor, type Policy, type Trigger } from '../src/core/index.ts'
import type { Commands } from '../src/infra/commands.ts'
import { SettingsSchema, type Rule } from '../src/policy.ts'
import type { Deployment } from '../src/deployment.ts'
import { testDeployment, testGitlabDeployment, testMultiRepoDeployment, testRepo } from './fixtures/deployment.ts'
import { deferred } from './fixtures/async.ts'
import { githubKind } from '../src/sources/github.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import '../src/forge/gitlab.ts'

/** Assessor fixture backed by in-memory repositories and fake GitHub Issue and file reads. */
function setup(strength: 'explicit' | 'inferred' = 'inferred', bodies = Array.from({ length: 5 }, (_, i) => `comment ${i}`),
  threadContext?: AssessorHost['threadContext'], options: { deployment?: Deployment; mode?: 'auto' | 'observe'; rules?: Rule[] } = {}) {
  const deployment = options.deployment ?? testDeployment()
  const settings = () => SettingsSchema.parse({ ...options.rules ? { policy: { rules: options.rules } } : {}, eval: { mode: options.mode ?? 'observe' } })
  const comments = bodies.map((body, i) => ({ id: i, html_url: `https://github.com/acme/widgets/issues/1#c${i}`,
    user: { login: 'bob' }, created_at: '2026-09-09T00:00:00Z', body }))
  const gate = { issue: undefined as Promise<void> | undefined }
  /** Repository reads the fake GitLab API answered: the scoped repository and the API path read. */
  const repoReads: { repoId: string; path: string }[] = []
  let currentRepo = 'main'
  const commands = {
    repository: deployment.repository, deployment,
    withSignal() { return commands },
    withRepo(repoId: string) { currentRepo = repoId; return commands },
    gitlab: vi.fn(async (schema: unknown, ..._rest: string[]) => {
      // A string first argument is the raw API path; otherwise it is a schema parsing the JSON answer.
      if (typeof schema === 'string') {
        repoReads.push({ repoId: currentRepo, path: schema })
        return currentRepo === 'web' ? 'export const value = 2\n' : 'export const value = 1\n'
      }
      return { default_branch: 'main' }
    }),
    gh: vi.fn(async (args: string[]) => {
      await gate.issue
      const number = Number(/issues\/(\d+)/.exec(args[1]!)?.[1])
      return args[1]!.includes('/comments') ? comments : { id: 100 + number, number, state: 'open',
        html_url: `https://github.com/acme/widgets/issues/${number}`,
        user: { login: 'bob' }, created_at: '2026-09-09T00:00:00Z', title: 'Issue', body: 'body' }
    }),
    run: vi.fn(async () => 'export const value = 1\n'),
    // A string first argument is a raw file path; otherwise validate the fake gh response against the schema.
    api: vi.fn(async (schema: unknown, ...rest: string[]) => typeof schema === 'string' ? 'export const value = 1\n'
      : (schema as { parse(value: unknown): unknown }).parse(await (commands as unknown as { gh(args: string[]): Promise<unknown> }).gh(['api', rest[0]!]))),
  } as unknown as Commands
  const repo = new MemoryRepositories()
  const sources = new SourceRegistry(() => settings())
  sources.register(githubKind)
  let engine!: Engine
  const host: AssessorHost = {
    get engine() { return engine }, commands, deployment, settings,
    threadContext: threadContext ?? (trigger => sources.threadContext(trigger)),
    effects: { enqueue: () => {}, handle: () => {} }, paused: () => false, deliver: async () => {}, candidateCard: async candidate => ({ eval_id: candidate.evalId }),
  }
  const assessor = new MasterAssessor(host)
  const policy: Policy = { version: 'v1', paused: false, evalTimeoutMs: 600_000, gate: () => ({ admissible: true, strength, basis: { via: 'followup' } }),
    revalidate: () => true, admitsInferred: rules => rules.length > 0 }
  const executor: Executor = { start: async () => {}, deliver: async () => {}, stop: async () => {} }
  const scope = { scope: () => ({ listened: true as const, observed: true }) }
  const outbox = { send: () => {}, status: () => undefined, withdraw: () => {} }
  engine = new Engine({ repo, policy: () => policy, scope, assessor, executor, outbox })
  const tools: Record<string, (args: unknown, signal: AbortSignal) => Promise<unknown>> = {}
  tools.orchestrator_eval_read = (args, signal) => assessor.read({} as Agent, EvalReadSchema.parse(args), signal)
  tools.orchestrator_eval_decide = (args, signal) => {
    const { trigger_id, ...result } = args as { trigger_id: string }
    return assessor.decide(trigger_id, AssessmentSchema.parse(result), signal)
  }
  // Per-Eval state retained by the assessor and released when the Eval ends.
  const kept = assessor as unknown as { evals: Map<string, unknown> }
  const size = () => kept.evals.size
  return { repo, engine, assessor, tools, size, gate, repoReads }
}
const issue = (n: number): Trigger => ({ id: `issue-${n}`, source: 'github', threads: [{ source: 'github', id: String(n) }], actor: { source: 'github', id: 'bob' }, human: true,
  at: new Date(Date.UTC(2026, 8, 9, 0, 0, n)).toISOString(), text: `issue ${n}`, url: `https://github.com/acme/widgets/issues/${n}`, meta: { number: n } })
const signal = new AbortController().signal

it('keeps nothing for an Eval once it is decided, as for one that timed out', async () => {
  const s = setup()
  for (let n = 1; n <= 3; n++) {
    s.engine.receive(issue(n)); s.engine.evaluateDue()
    await s.assessor.context(`issue-${n}`, signal)
    await s.tools.orchestrator_eval_read!({ trigger_id: `issue-${n}`, resource: 'file', path: 'src/value.ts', offset: 0 }, signal)
    expect(s.size()).toBeGreaterThan(0)
    s.engine.decide(`issue-${n}`, { kind: 'ignore', reason: 'not a request' })
    expect(s.size()).toBe(0)
  }
  s.engine.receive(issue(9)); s.engine.evaluateDue()
  await s.assessor.context('issue-9', signal)
  const thread = s.repo.threads.get('github:9')!
  s.repo.threads.save({ ...thread, expired: 2, evaluating: { ...thread.evaluating!, delivered: '2000-01-01T00:00:00.000Z', deadline: '2000-01-01T00:00:00.000Z' } })
  s.engine.evaluateDue()
  expect(s.size()).toBe(0)
})

it('keeps nothing from a context read that finishes after its Eval was decided', async () => {
  const s = setup()
  const hold = deferred()
  s.gate.issue = hold.promise
  s.engine.receive(issue(1)); s.engine.evaluateDue()
  const details = s.assessor.context('issue-1', signal)
  s.engine.decide('issue-1', { kind: 'ignore', reason: 'not a request' })
  hold.resolve()
  await expect(details).rejects.toThrow('This assessment has finished')
  expect(s.size()).toBe(0)
})

it('reads the context of a Trigger through its Source, and none for a Source that gives none', async () => {
  const s = setup()
  s.engine.receive(issue(1)); s.engine.evaluateDue()
  const context = await s.assessor.context('issue-1', signal)
  expect(context.thread).toMatchObject({ complete: true, loaded_messages: 6, source_found: true })
  const page = await s.tools.orchestrator_eval_read!({ trigger_id: 'issue-1', resource: 'thread', offset: 0 }, signal) as { text: string }
  expect(JSON.parse(page.text)).toMatchObject({ next_read: null,
    messages: expect.arrayContaining([expect.objectContaining({ text: 'comment 0' })]) })
  const other: Trigger = { ...issue(2), id: 'other-2', source: 'probe', threads: [{ source: 'probe', id: '2' }], actor: { source: 'probe',
    id: 'bob' } }
  s.engine.receive(other); s.engine.evaluateDue()
  expect((await s.assessor.context('other-2', signal)).thread).toMatchObject({ error: expect.stringContaining('gives no Thread context') })
  await expect(s.tools.orchestrator_eval_read!({ trigger_id: 'other-2', resource: 'thread', offset: 0 },
    signal)).rejects.toThrow('gives no Thread context')
  // The Trigger's own text is still readable when its Source provides no Thread context.
  expect(await s.tools.orchestrator_eval_read!({ trigger_id: 'other-2', resource: 'message', offset: 0 },
    signal)).toMatchObject({ text: 'issue 2' })
})
it('routes an explicit candidate instead of assessing it: each eval tool names the routing tools', async () => {
  const s = setup('explicit')
  s.engine.receive(issue(1)); s.engine.evaluateDue()
  const routed = 'orchestrator_route with its trigger_id and kind accept, attach, stop or ignore'
  await expect(s.assessor.context('issue-1', signal)).rejects.toThrow(routed)
  await expect(s.tools.orchestrator_eval_read!({ trigger_id: 'issue-1', resource: 'message', offset: 0 }, signal)).rejects.toThrow(routed)
  const direction = { implementation_requested: false, target_basis: 'undetermined', requires_design_decision: false, evidence: 'chatter' }
  const decision = { trigger_id: 'issue-1', decision: 'ignore', rule_assessments: [], direction, title: 't', scope: 's', reason: 'r' }
  await expect(s.tools.orchestrator_eval_decide!(decision, signal)).rejects.toThrow(routed)
})

it('asks the assessment only for decisions its tool accepts, which no longer include reopen or stop', () => {
  expect(mainAdmissionPolicy).not.toMatch(/reopen|decision=stop/)
  const direction = { implementation_requested: true, target_basis: 'specified', requires_design_decision: false, evidence: 'e' }
  const result = (decision: string, extra = {}) =>
    AssessmentSchema.safeParse({ decision, rule_assessments: [], direction, title: 't', scope: 's', reason: 'r', ...extra }).success
  expect([result('ignore'), result('unavailable'), result('reopen'), result('stop')]).toEqual([true, true, false, false])
  expect(result('ignore', { ticket_id: 't' })).toBe(false)
})

it('loads a window without the assessment instructions: the trigger once, cut messages with their length, and stubs for the rest',
  async () => {
  const bodies = Array.from({ length: 30 }, (_, i) => `comment ${i}: ${'the label reads oddly on the settings page. '.repeat(i % 4 === 0
    ? 40 : 3)}`)
  const s = setup('inferred', bodies)
  const trigger = { ...issue(1), id: 'c15', text: bodies[15]!, url: 'https://github.com/acme/widgets/issues/1#c15', meta: { number: 1,
    kind: 'comment' } }
  s.engine.receive(trigger); s.engine.evaluateDue()
  const result = await s.assessor.context('c15', signal) as Record<string, unknown> & { thread: { messages: Record<string, unknown>[] } }
  expect(result).not.toHaveProperty('instructions')
  expect(result.text).toBe(bodies[15])
  const messages = new Map(result.thread.messages.map(message => [message.id as string, message]))
  const at = (i: number) => messages.get(`https://github.com/acme/widgets/issues/1#c${i}`)!
  // The trigger's own text is given once at top level; its two nearest neighbours keep more text than the rest of the window.
  expect(at(15)).toEqual({ id: expect.any(String), from: 'bob', at: expect.any(String), trigger: true })
  expect(at(16)).toMatchObject({ chars: bodies[16]!.length, text: `${bodies[16]!.slice(0, 1200)}…` })
  expect(at(12)).toMatchObject({ chars: bodies[12]!.length, text: `${bodies[12]!.slice(0, 400)}…` })
  expect(at(14)).toMatchObject({ text: bodies[14] })
  expect(at(14)).not.toHaveProperty('chars')
  // Messages outside the window are stubs that orchestrator_eval_read can read in full.
  expect(at(8)).toEqual({ id: expect.any(String), from: 'bob', preview: bodies[8]!.slice(0, 50) })
  const whole = await s.tools.orchestrator_eval_read!({ trigger_id: 'c15', resource: 'message', message_id: at(8).id }, signal)
  expect(JSON.stringify(whole)).toContain(bodies[8]!.slice(-40))
  expect(JSON.stringify(result).length).toBeLessThan(9000)
})

it('lets the main Session read on from the cursor its loaded window ends with, and points a cut batch message at its whole text', async () => {
  // Every page returns a next cursor so the bounded window ends with a continuation cursor.
  const page = (cursor?: string) => {
    const n = Number(cursor ?? 0)
    const message = { id: `m${n}`, from: 'bob', at: new Date(Date.UTC(2026, 8, 9, 0, 0, n)).toISOString(), text: `message ${n}` }
    return { messages: [message], next: String(n + 1), body: { messages: [message] } }
  }
  const context = { messageId: 'm0', read: async (_commands: Commands, _part: string, cursor?: string) => page(cursor), images: () => [],
    image: async () => { throw new Error('No images') } }
  const s = setup('inferred', undefined, () => context)
  s.engine.receive(issue(1))
  const long = { ...issue(2), id: 'long', threads: issue(1).threads, text: 'a long follow-up. '.repeat(40) }
  s.engine.receive(long); s.engine.evaluateDue()
  const result = await s.assessor.context('long', signal) as { thread: { next_cursor?: string }, batch: Record<string, unknown>[] }
  expect(result.thread.next_cursor).toBe('10')
  const more = await s.tools.orchestrator_eval_read!({ trigger_id: 'long', resource: 'thread', cursor: '10' }, signal)
  expect(JSON.stringify(more)).toContain('message 10')
  const shorter = { trigger_id: 'issue-1' }
  expect(result.batch).toEqual([expect.objectContaining(shorter)])
  const s2 = setup('inferred', undefined, () => context)
  s2.engine.receive(long); s2.engine.receive({ ...issue(3), threads: issue(1).threads }); s2.engine.evaluateDue()
  const other = await s2.assessor.context('issue-3', signal) as { batch: Record<string, unknown>[] }
  expect(other.batch).toEqual([expect.objectContaining({ trigger_id: 'long', chars: long.text.length, read: 'trigger/long' })])
})

it('names in the payload the enabled rules that apply to the candidate\'s Source', async () => {
  const rules: Rule[] = [
    { id: 'copy', name: 'Copy', enabled: true, instruction: 'Fix typos.' },
    { id: 'review-fix', name: 'Review fixes', enabled: true, sources: ['github', 'gitlab', 'gerrit'], instruction: 'Fix review comments.' },
    { id: 'chat-rule', name: 'Chat', enabled: true, sources: ['feishu'], instruction: 'Answer in chat.' },
    { id: 'design-question', name: 'Design questions', enabled: false, kind: 'answer', sources: ['github'], instruction: 'Answer design questions.' },
  ]
  const s = setup('inferred', undefined, undefined, { rules })
  s.engine.receive(issue(1)); s.engine.evaluateDue()
  expect(await s.assessor.context('issue-1', signal)).toMatchObject({ rules: ['copy', 'review-fix'] })
  const chat = { ...issue(2), id: 'chat-2', source: 'feishu', threads: [{ source: 'feishu', id: 'f2' }], meta: {} }
  s.engine.receive(chat); s.engine.evaluateDue()
  expect(await s.assessor.context('chat-2', signal)).toMatchObject({ rules: ['copy', 'chat-rule'] })
})

it('checks an assessment against the rules that apply to the candidate\'s Source', async () => {
  const rules: Rule[] = [
    { id: 'copy', name: 'Copy', enabled: true, instruction: 'Fix typos.' },
    { id: 'review-fix', name: 'Review fixes', enabled: true, sources: ['github'], instruction: 'Fix review comments.' },
  ]
  const base = { title: 'Fix', scope: 'small', reason: 'asked', intent_evidence: 'quote', worktree_name: 'fix-thing',
    direction: { implementation_requested: true, target_basis: 'specified' as const, requires_design_decision: false, evidence: 'asked' } }
  // A GitHub candidate is judged on copy and review-fix.
  const github = setup('inferred', undefined, undefined, { rules, mode: 'auto' })
  github.engine.receive(issue(1)); github.engine.evaluateDue()
  await expect(github.tools.orchestrator_eval_decide!({ trigger_id: 'issue-1', decision: 'accept', ...base,
    rule_assessments: [{ rule_id: 'copy', matched: true, reason: 'typo' }] }, signal)).rejects.toThrow('Exactly one assessment for every enabled rule')
  expect(await github.tools.orchestrator_eval_decide!({ trigger_id: 'issue-1', decision: 'accept', ...base,
    rule_assessments: [{ rule_id: 'copy', matched: true, reason: 'typo' }, { rule_id: 'review-fix', matched: false, reason: 'no comment' }] }, signal))
    .toMatchObject({ state: 'accept' })
  // A Feishu candidate is judged on copy alone: the GitHub-only rule is neither required nor allowed.
  const chat = setup('inferred', undefined, undefined, { rules, mode: 'auto' })
  const trigger = { ...issue(2), id: 'chat-2', source: 'feishu', threads: [{ source: 'feishu', id: 'f2' }], meta: {} }
  chat.engine.receive(trigger); chat.engine.evaluateDue()
  await expect(chat.tools.orchestrator_eval_decide!({ trigger_id: 'chat-2', decision: 'accept', ...base,
    rule_assessments: [{ rule_id: 'copy', matched: true, reason: 'typo' }, { rule_id: 'review-fix', matched: false, reason: 'no' }] }, signal))
    .rejects.toThrow('Exactly one assessment for every enabled rule')
  expect(await chat.tools.orchestrator_eval_decide!({ trigger_id: 'chat-2', decision: 'accept', ...base,
    rule_assessments: [{ rule_id: 'copy', matched: true, reason: 'typo' }] }, signal)).toMatchObject({ state: 'accept' })
})

/** A GitLab Trigger of an Issue in `repo` (`main` has no repo id in its meta, as the Source records it). */
const gitlabIssue = (repo: string): Trigger => ({ id: 'issue-1', source: 'gitlab',
  threads: [{ source: 'gitlab', id: `${repo === 'main' ? '' : `${repo}:`}issue:1` }], actor: { source: 'gitlab', id: 'alice' }, human: true,
  addressed: 'mention', at: '2026-09-09T00:00:01Z', text: 'please fix both',
  url: `https://gitlab.example.com/acme/${repo === 'main' ? 'widgets' : repo}/-/issues/1`,
  meta: { iid: 1, isMr: false, kind: 'issue', ...(repo === 'main' ? {} : { repoId: repo }) } })
/** A GitLab thread context whose one page holds the trigger's own message. */
const gitlabContext = (): NonNullable<AssessorHost['threadContext']> => () => ({
  messageId: 'm0', images: () => [], image: async () => { throw new Error('No images') },
  read: async () => ({ messages: [{ id: 'm0', from: 'alice', at: '2026-09-09T00:00:01Z', text: 'please fix both' }], body: { messages: [] } }),
})

it('chooses repositories: defaults, order, deduplication, source repository first, and validation', () => {
  const repos = testMultiRepoDeployment().repos
  expect(resolveRepos({ repos }, undefined, undefined)).toEqual([{ id: 'main', role: 'change' }])
  // No declaration takes the source repository, or main for a source not bound to a repository.
  expect(resolveRepos({ repos }, undefined, 'web')).toEqual([{ id: 'web', role: 'change' }])
  expect(resolveRepos({ repos }, [], 'web')).toEqual([{ id: 'web', role: 'change' }])
  // A non-repo-bound request uses its declared order and adds neither main nor another repository.
  expect(resolveRepos({ repos }, [{ repo_id: 'web' }], undefined)).toEqual([{ id: 'web', role: 'change' }])
  expect(resolveRepos({ repos }, [{ repo_id: 'web', role: 'change' }, { repo_id: 'main', role: 'context' }], undefined))
    .toEqual([{ id: 'web', role: 'change' }, { id: 'main', role: 'context' }])
  // One target is always a change ticket, even a companion repository declared as context.
  expect(resolveRepos({ repos }, [{ repo_id: 'web', role: 'context' }], undefined)).toEqual([{ id: 'web', role: 'change' }])
  // Duplicates keep the first declaration.
  expect(resolveRepos({ repos }, [{ repo_id: 'web', role: 'change' }, { repo_id: 'web', role: 'context' }], undefined))
    .toEqual([{ id: 'web', role: 'change' }])
  // A repo-bound source already declared moves first keeping its declared role; the others keep their relative order.
  expect(resolveRepos({ repos }, [{ repo_id: 'main', role: 'context' }, { repo_id: 'web', role: 'change' }], 'web'))
    .toEqual([{ id: 'web', role: 'change' }, { id: 'main', role: 'context' }])
  expect(resolveRepos({ repos }, [{ repo_id: 'main', role: 'change' }, { repo_id: 'web', role: 'context' }], 'web'))
    .toEqual([{ id: 'web', role: 'context' }, { id: 'main', role: 'change' }])
  // A repo-bound source missing from the declaration is prepended as context; no other repository is added.
  expect(resolveRepos({ repos }, [{ repo_id: 'main', role: 'change' }], 'web')).toEqual([{ id: 'web', role: 'context' }, { id: 'main', role: 'change' }])
  expect(resolveRepos({ repos }, [{ repo_id: 'web', role: 'change' }], 'main')).toEqual([{ id: 'main', role: 'context' }, { id: 'web', role: 'change' }])
  // Unknown repositories and roles are refused with the configured repositories or roles named.
  expect(() => resolveRepos({ repos }, [{ repo_id: 'mobile' }], 'main')).toThrow('Unknown repository "mobile"; this deployment\'s repositories are main, web')
  expect(() => resolveRepos({ repos }, [{ repo_id: 'web', role: 'write' as never }], undefined)).toThrow('Unknown repository role "write"; use change or context')
  expect(() => resolveRepos({ repos }, undefined, 'mobile')).toThrow('Unknown repository "mobile"')
})

it('binds GitHub and GitLab triggers to repositories and Feishu and Meego triggers to none', () => {
  const trigger = (source: string, meta: Record<string, unknown> = {}, channel?: Trigger['channel']): Trigger =>
    ({ id: 't', source, threads: [{ source, id: 'x' }], actor: { source, id: 'alice' }, human: true, at: '', text: 'x', meta, ...(channel ? { channel } : {}) })
  expect(sourceRepoOf(trigger('github'))).toBe('main')
  expect(sourceRepoOf(trigger('gitlab', { repoId: 'web' }))).toBe('web')
  expect(sourceRepoOf(trigger('gitlab', {}, { source: 'gitlab', thread: 'gitlab:web:mr:12', address: { repo: 'web', project: 'acme/web' } }))).toBe('web')
  expect(sourceRepoOf(trigger('gitlab'))).toBe('main')
  expect(sourceRepoOf(trigger('feishu', { chatId: 'oc' }))).toBeUndefined()
  expect(sourceRepoOf(trigger('meego'))).toBeUndefined()
  // The catalog and source repository appear only when the deployment has more than one repository.
  const repos = testMultiRepoDeployment().repos
  expect(repositoriesPayload([testRepo('main', 'acme/widgets')], 'main')).toEqual({})
  expect(repositoriesPayload(repos, 'web')).toEqual({ repositories: [
    { id: 'main', forge: 'gitlab', project: 'acme/widgets', primary: true, default_branch: 'main' },
    { id: 'web', forge: 'gitlab', project: 'acme/web', primary: false, default_branch: 'main' }], source_repo: 'web' })
  expect(repositoriesPayload(repos, undefined)).not.toHaveProperty('source_repo')
})

it('shows repositories and source_repo only to a multi-repository assessment, and reads files from the named repository', async () => {
  const s = setup('inferred', undefined, gitlabContext(), { deployment: testMultiRepoDeployment() })
  s.engine.receive(gitlabIssue('web')); s.engine.evaluateDue()
  const context = await s.assessor.context('issue-1', signal)
  expect(context).toMatchObject({ source: { kind: 'gitlab', thread: 'gitlab:web:issue:1' }, source_repo: 'web', repositories: [
    { id: 'main', forge: 'gitlab', project: 'acme/widgets', primary: true, default_branch: 'main' },
    { id: 'web', forge: 'gitlab', project: 'acme/web', primary: false, default_branch: 'main' }] })
  const read = (args: Record<string, unknown>) => s.tools.orchestrator_eval_read!({ trigger_id: 'issue-1', resource: 'file', path: 'src/value.ts', offset: 0, ...args }, signal)
  // A file read defaults to the source repository; `repo` reads another; the two do not share a cache entry.
  expect((await read({}) as { text: string }).text).toBe('export const value = 2\n')
  expect((await read({ repo: 'main' }) as { text: string }).text).toBe('export const value = 1\n')
  expect(s.repoReads).toEqual([{ repoId: 'web', path: 'repository/files/src%2Fvalue.ts/raw?ref=main' },
    { repoId: 'main', path: 'repository/files/src%2Fvalue.ts/raw?ref=main' }])
  await expect(read({ repo: 'mobile' })).rejects.toThrow('Unknown repository "mobile"; this deployment\'s repositories are main, web')
  // `repo` belongs to file/directory reads only, and schema validation rejects it elsewhere.
  expect(() => s.tools.orchestrator_eval_read!({ trigger_id: 'issue-1', resource: 'message', repo: 'web', offset: 0 }, signal)).toThrow('repo is only for file/directory')
  expect(EvalReadSchema.safeParse({ trigger_id: 't', resource: 'message', repo: 'web' }).success).toBe(false)
  expect(EvalReadSchema.safeParse({ trigger_id: 't', resource: 'file', path: 'a.ts', repo: 'web' }).success).toBe(true)
  // A single-repository deployment keeps the payload it had.
  const single = setup('inferred', undefined, gitlabContext(), { deployment: testGitlabDeployment() })
  single.engine.receive(gitlabIssue('main')); single.engine.evaluateDue()
  const bare = await single.assessor.context('issue-1', signal)
  expect(bare).not.toHaveProperty('repositories')
  expect(bare).not.toHaveProperty('source_repo')
})

it('accepts several repositories as a requirement group and refuses an unknown repository before creating any ticket', async () => {
  const rules: Rule[] = [{ id: 'copy', name: 'Copy', enabled: true, instruction: 'Fix typos.' },
    { id: 'visual', name: 'Visual', enabled: true, instruction: 'Fix colors.' }]
  const s = setup('inferred', undefined, gitlabContext(), { deployment: testMultiRepoDeployment(), mode: 'auto', rules })
  s.engine.receive(gitlabIssue('web')); s.engine.evaluateDue()
  const base = { trigger_id: 'issue-1', decision: 'accept', title: 'Fix login', worktree_name: 'fix-login', scope: 'fix the login',
    reason: 'Explicit request', intent_evidence: '"please fix both"', acknowledgement: '收到。',
    rule_assessments: [{ rule_id: 'copy', matched: true, reason: 'copy change' }, { rule_id: 'visual', matched: false, reason: 'not visual' }],
    direction: { implementation_requested: true, target_basis: 'specified', requires_design_decision: false, evidence: 'it names the change' } }
  await expect(s.tools.orchestrator_eval_decide!({ ...base, repos: [{ repo_id: 'mobile' }] }, signal))
    .rejects.toThrow('Unknown repository "mobile"; this deployment\'s repositories are main, web')
  expect(s.repo.tickets.list()).toEqual([])
  expect(s.repo.groups.list()).toEqual([])
  // The request declared the source repository (web) second and main as context: web moves first keeping change, main stays context.
  const decided = await s.tools.orchestrator_eval_decide!({ ...base,
    repos: [{ repo_id: 'main', role: 'context' }, { repo_id: 'web', role: 'change' }] }, signal) as Record<string, unknown>
  const group = s.repo.groups.list()[0]!
  expect(group.repos.map(entry => [entry.repoId, entry.role])).toEqual([['web', 'change'], ['main', 'context']])
  const [primaryId, contextId] = group.repos.map(entry => entry.ticketId) as [string, string]
  expect(decided).toEqual({ state: 'accept', ticket_id: primaryId, ticket_ids: [primaryId, contextId], group_id: group.id, reason: 'Explicit request' })
  expect(group.name).toMatch(/^fix-login-[0-9a-f]{12}$/)
  expect(s.repo.tickets.get(primaryId)).toMatchObject({ groupId: group.id, execution: { repoId: 'web', role: 'change' } })
  expect(s.repo.tickets.get(contextId)).toMatchObject({ groupId: group.id, execution: { repoId: 'main', role: 'context' } })
})
