/** Gerrit REST payloads of project `acme/widgets` on `https://gerrit.example.com`, a fake transport answering them, and a Gerrit Source host. */
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { vi } from 'vitest'
import { sourceContextOf, type SourceContextDeps } from '../../src/app/source-context.ts'
import { Store } from '../../src/app/store.ts'
import { Engine, type Execution, type Ticket, type Trigger } from '../../src/core/index.ts'
import type { Deployment, GerritAccount, RepoAccount } from '../../src/deployment.ts'
import { CliError, Commands } from '../../src/infra/commands.ts'
import { HealthBoard } from '../../src/infra/health.ts'
import { setGerritTransport, type GerritTransport, type GerritTransportRequest } from '../../src/forge/gerrit-http.ts'
import { SettingsSchema, settingsPolicy } from '../../src/policy.ts'
import { gerritKind } from '../../src/sources/gerrit.ts'
import { SourceRegistry } from '../../src/sources/registry.ts'
import { testGitlab, testMachine } from './deployment.ts'

export const GERRIT_URL = 'https://gerrit.example.com'
export const GERRIT_HOST = 'gerrit.example.com'
export const WEB_URL = 'https://gerrit.example.com/c/acme/web/+/7'
export const CHANGE_URL = 'https://gerrit.example.com/c/acme/widgets/+/12'
/** The agent's Gerrit account: a service user (dedicated) with account id 1000096. */
export const AGENT: GerritAccount = { url: GERRIT_URL, host: GERRIT_HOST, web: GERRIT_URL, project: 'acme/widgets', login: 'agent-bot', accountId: 1000096,
  email: 'agent-bot@example.com', emails: ['agent-bot@example.com', 'bot@example.com'], identity: 'dedicated', trigger: 'agent',
  credentialFile: '/tmp/gerrit-netrc', serviceUser: true }
export const testGerrit = (overrides: Partial<GerritAccount> = {}): GerritAccount => ({ ...AGENT, ...overrides })
/** A Gerrit repository account for fixtures: `web` is companion project `acme/web`. */
export const testGerritRepo = (id: string, project: string, overrides: Partial<RepoAccount> = {}): RepoAccount =>
  ({ id, forge: 'gerrit', source: 'gerrit', connection: 'gerrit', project, defaultBranch: 'main', web: GERRIT_URL, ...overrides })
/** A Gerrit deployment of project `acme/widgets`, with `repos` (default: just `main`). */
export const testGerritDeployment = (overrides: Partial<Deployment> & { gerrit?: GerritAccount } = {}): Deployment => {
  const gerrit = overrides.gerrit ?? testGerrit()
  const repository = overrides.repository ?? gerrit.project
  const repos = overrides.repos ?? [testGerritRepo('main', repository)]
  const account = { kind: 'gerrit' as const, login: gerrit.login, email: gerrit.email, repository, web: gerrit.url }
  return {
    ...testMachine({ forge: 'gerrit' }), forge: 'gerrit', repository, repos, gerrit, account, forges: ['gerrit'],
    connections: [{ id: 'gerrit', forge: 'gerrit', source: 'gerrit', account, web: gerrit.url }],
    ...overrides,
  }
}
/** A Gerrit deployment with companion repository `web` (`acme/web`) besides `main` (`acme/widgets`). */
export const testMultiRepoGerritDeployment = (overrides: Partial<Deployment> & { gerrit?: GerritAccount } = {}): Deployment => {
  const gerrit = overrides.gerrit ?? testGerrit()
  return testGerritDeployment({ ...overrides, repos: overrides.repos
    ?? [testGerritRepo('main', overrides.repository ?? gerrit.project), testGerritRepo('web', 'acme/web')] })
}
/** A mixed deployment: GitLab is primary (`main` = `acme/widgets`), Gerrit is an added connection (`gerrit` = `acme/gerrit-app`, companion `proto` = `acme/proto`). */
export const testMixedGerritDeployment = (overrides: Partial<Deployment> = {}): Deployment => {
  const account = { kind: 'gitlab' as const, login: 'gitlab-bot', email: 'gitlab-bot@example.com', repository: 'acme/widgets', web: 'https://gitlab.example.com' }
  const gerritAccount = { kind: 'gerrit' as const, login: AGENT.login, email: AGENT.email, repository: 'acme/gerrit-app', web: GERRIT_URL }
  return {
    ...testMachine({ forge: 'gitlab' }), forge: 'gitlab', repository: 'acme/widgets',
    repos: [
      { id: 'main', forge: 'gitlab', source: 'gitlab', connection: 'gitlab', project: 'acme/widgets', projectId: 42, defaultBranch: 'main', web: 'https://gitlab.example.com' },
      { id: 'web', forge: 'gitlab', source: 'gitlab', connection: 'gitlab', project: 'acme/web', projectId: 43, defaultBranch: 'main', web: 'https://gitlab.example.com' },
      { id: 'gerrit', forge: 'gerrit', source: 'gerrit', connection: 'gerrit', project: 'acme/gerrit-app', defaultBranch: 'main', web: GERRIT_URL },
      { id: 'proto', forge: 'gerrit', source: 'gerrit', connection: 'gerrit', project: 'acme/proto', defaultBranch: 'main', web: GERRIT_URL },
    ],
    gerrit: testGerrit({ project: 'acme/gerrit-app' }), gitlab: testGitlab({ login: 'gitlab-bot', email: 'gitlab-bot@example.com', projectId: 42 }),
    account,
    forges: ['gitlab', 'gerrit'],
    connections: [{ id: 'gitlab', forge: 'gitlab', source: 'gitlab', account, web: 'https://gitlab.example.com' },
      { id: 'gerrit', forge: 'gerrit', source: 'gerrit', account: gerritAccount, web: GERRIT_URL }],
    ...overrides,
  }
}

/** A GitLab-style user in Gerrit payloads. */
export const user = (username: string, fields: Record<string, unknown> = {}) =>
  ({ _account_id: 1000000 + username.length, username, name: username, email: `${username}@example.com`, ...fields })
/** Alice, a human account in the project. */
export const ALICE = user('alice')
/** The operator's own account as a personal-identity Gerrit configuration: alice (account id 1000005 in the fixture). */
export const personalGerrit = (overrides: Partial<GerritAccount> = {}): GerritAccount =>
  testGerrit({ identity: 'personal', login: 'alice', accountId: ALICE._account_id, email: 'alice@example.com', emails: ['alice@example.com'],
    serviceUser: false, ...overrides })
/** The agent's service account as Gerrit reports it (with the SERVICE_USER tag). */
export const agentAccount = (fields: Record<string, unknown> = {}) =>
  ({ _account_id: AGENT.accountId, username: AGENT.login, name: 'Agent Bot', email: AGENT.email, tags: ['SERVICE_USER'], ...fields })
/** A change of `project`; `messages` may be given directly, as a query with `o=MESSAGES` returns them. */
export const change = (number: number, fields: Record<string, unknown> = {}) => ({
  _number: number, project: 'acme/widgets', branch: 'main', subject: 'Fix the margin', status: 'NEW', owner: ALICE,
  created: '2026-09-09 00:00:00.000000000', updated: '2026-09-09 00:00:00.000000000', change_id: `I${String(number).padStart(40, '0')}`,
  current_revision: 'abc1234def5678', current_revision_number: 1, messages: [], labels: {}, ...fields,
})
/** A change of the companion repository `web`. */
export const webChange = (number: number, fields: Record<string, unknown> = {}) =>
  change(number, { project: 'acme/web', ...fields })
/** One change message by `author`; `fields` may add `tag`, `real_author` or override `date`. */
export const message = (id: string, author: Record<string, unknown> | null | undefined, text: string, fields: Record<string, unknown> = {}) => ({
  id, ...author === undefined ? {} : { author }, date: '2026-09-09 00:00:00.000000000', message: text, ...fields,
})
/** One inline comment on `path` (default `src/render.ts`) by `author`; `fields` may add `tag`, `side`, `in_reply_to` or override `line`. */
export const comment = (id: string, author: Record<string, unknown>, text: string, fields: Record<string, unknown> = {}) => ({
  id, patch_set: 1, line: 43, message: text, updated: '2026-09-09 00:00:00.000000000', ...fields, author,
})
/** The `/comments` map of `path` to comments. */
export const commentsOf = (path: string, list: unknown[]) => ({ [path]: list })

/** A fake HTTP answer: the transport returns this status and text rather than a 200 answer. */
export class HttpAnswer { constructor(readonly status: number, readonly text = '') {} }
/** An HTTP error answer for a fake Gerrit route. */
export const refused = (status: number, text = ''): HttpAnswer => new HttpAnswer(status, text)
const STATUS: Record<number, string> = { 400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found', 409: 'Conflict', 500: 'Internal Server Error',
  502: 'Bad Gateway', 503: 'Service Unavailable' }
type Route = unknown | ((request: GerritTransportRequest, body: unknown) => unknown)
/** One recorded Gerrit request: its method, path (relative to `/a/`), full URL and decoded JSON body. */
export interface GerritCall { method: string; path: string; url: string; login: string; ca?: string; body?: unknown }
/**
 * Installs a fake Gerrit transport answering from `routes` by `"<METHOD> <path>"`, then by `<path>`, `<METHOD> <path without query>`
 * and `<path without query>`; a missing route is 404, an `HttpAnswer` answers its status, an `Error` rejects the transport, and
 * other values answer 200 JSON wrapped in Gerrit's `)]}'` envelope. Every request is recorded. The returned `stop()` restores
 * node:https (call it, or rely on `afterEach` calling `setGerritTransport(undefined)`).
 */
export function gerritApi(routes: Record<string, Route> = {}) {
  const calls: GerritCall[] = []
  const transport: GerritTransport = async request => {
    const body = request.body === undefined ? undefined : JSON.parse(request.body) as unknown
    calls.push({ method: request.method, path: request.path, url: request.url.toString(), login: request.login,
      ...request.ca ? { ca: request.ca } : {}, ...body !== undefined ? { body } : {} })
    const bare = request.path.split('?')[0]!
    const keys = [`${request.method} ${request.path}`, request.path, `${request.method} ${bare}`, bare]
    const key = keys.find(candidate => candidate in routes)
    const route = key === undefined ? undefined : routes[key]
    const value = typeof route === 'function' ? (route as (request: GerritTransportRequest, body: unknown) => unknown)(request, body) : route
    if (value instanceof Error) throw value
    if (value instanceof HttpAnswer) return { status: value.status, statusText: STATUS[value.status] ?? '', text: value.text }
    if (value === undefined || value === null) return { status: 404, statusText: 'Not Found', text: 'Not found' }
    const text = typeof value === 'string' ? value : JSON.stringify(value)
    return { status: 200, statusText: 'OK', text: `)]}'\n${text}` }
  }
  setGerritTransport(transport)
  return { calls, transport, stop: () => setGerritTransport(undefined),
    reads: () => calls.map(call => call.path), bare: () => calls.map(call => call.path.split('?')[0]) }
}

/**
 * A Gerrit Source's context over a real Store in a temporary directory, as tests/sources.spec.ts builds it: the Gerrit
 * Source on with `config`, allowed alice, and an Engine with stand-in ports. Close it with `store.close()`.
 */
export function gerritHost(config: Record<string, unknown> = {}, overrides: Partial<SourceContextDeps> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'gerrit-'))
  const credentialFile = join(dir, 'netrc')
  writeFileSync(credentialFile, `machine ${GERRIT_HOST} login ${overrides.deployment?.gerrit?.login ?? AGENT.login} password test-secret\n`, { mode: 0o600 })
  const store = new Store(join(dir, 'db.sqlite'))
  store.saveSettings(SettingsSchema.parse({ eval: { mode: 'auto' }, sources: { gerrit: { enabled: true, config } },
    policy: { sources: { gerrit: { allowed: [{ id: 'alice' }] } } } }))
  const board = new HealthBoard()
  const sources = new SourceRegistry(() => store.settings(), board)
  sources.register(gerritKind)
  const executor = { start: vi.fn(async () => {}), deliver: vi.fn(async () => {}), stop: vi.fn(async () => {}) }
  const engine = new Engine({ repo: store, scope: sources, policy: () => settingsPolicy(store.settings(), sources),
    assessor: { request: vi.fn(async () => {}) }, executor, outbox: { send: () => {}, status: () => undefined, withdraw: () => {} } })
  const base = overrides.deployment ?? testGerritDeployment()
  // Every Gerrit request reads the netrc file, so the fixture deployment points at the temporary one with its login.
  const deployment = base.gerrit ? { ...base, gerrit: { ...base.gerrit, credentialFile } } : base
  const commands = new Commands(() => deployment, {}, new AbortController().signal)
  const receive = vi.fn(async (trigger: Trigger) => { const result = engine.receive(trigger); engine.evaluateDue(); return result })
  const deps: SourceContextDeps = { store, engine, outbox: { send: message => { store.receipts.add(message) } }, commands, sources, deployment,
    ready: Promise.resolve(), configured: () => true, receive, ...overrides }
  return { ...deps, store, engine, executor, commands, receive, board, ctx: sourceContextOf(deps, gerritKind),
    context: (kind: { kind: string; health: readonly string[] }) => sourceContextOf(deps, kind) }
}
export type GerritHost = ReturnType<typeof gerritHost>
/** A Ticket of alice's explicit request, open and working on `name`. */
export const ticket = (id: string, fields: Partial<Ticket> = {}): Ticket => ({ id, title: id, decisionId: `d-${id}`,
  mandate: { strength: 'explicit', policyVersion: '', basis: { via: 'listed' }, actor: { source: 'gerrit', id: 'alice' }, scope: '' },
  channels: [], assignments: [{ id: `a-${id}`, state: 'running', createdAt: '2026-09-01T00:00:00Z' }], inputs: [], undelivered: [],
  createdAt: '2026-09-01T00:00:00Z', updatedAt: '2026-09-01T00:00:00Z', origin: { triggerId: `source-${id}`, triggerIds: [] }, ...fields })
/** An execution block of `name`, in repository `repoId` (`main` when absent) and role `role`. */
export const execution = (name: string, fields: Partial<Execution> = {}): Execution => ({ name, directory: `/w/${name}`, assignment: '', ...fields })
export { CliError }
