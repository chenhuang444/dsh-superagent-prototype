/** GitLab REST v4 payloads of project `acme/widgets` on `https://gitlab.example.com`, and a stand-in for `glab api` answering them. */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { vi } from 'vitest'
import { sourceContextOf, type SourceContextDeps } from '../../src/app/source-context.ts'
import { Store } from '../../src/app/store.ts'
import { Engine, type Execution, type Ticket, type Trigger } from '../../src/core/index.ts'
import { Commands, commandError } from '../../src/infra/commands.ts'
import { HealthBoard } from '../../src/infra/health.ts'
import { SettingsSchema, settingsPolicy } from '../../src/policy.ts'
import { gitlabKind } from '../../src/sources/gitlab.ts'
import { SourceRegistry } from '../../src/sources/registry.ts'
import { testGitlabDeployment } from './deployment.ts'

export const WEB = 'https://gitlab.example.com/acme/widgets'
/** The companion repository `web` (`acme/web`, project id 43) the multi-repository fixtures use. */
export const WEB_REPO = 'https://gitlab.example.com/acme/web'
const user = (username: string, bot = false) => ({ id: 100, username, name: username, state: 'active', avatar_url: 'x',
  web_url: `https://gitlab.example.com/${username}`, ...bot ? { bot: true } : {} })
/** An Issue opened by alice. */
export const issue = (iid: number, fields: Record<string, unknown> = {}) => ({ id: 1000 + iid, iid, project_id: 42, title: 'Login fails',
  description: 'details', state: 'opened', created_at: '2026-09-09T00:00:00Z', updated_at: '2026-09-09T00:00:00Z', labels: [],
  author: user('alice'), web_url: `${WEB}/-/issues/${iid}`, ...fields })
/** An open MR by carol from branch `fix` of the project. */
export const mr = (iid: number, fields: Record<string, unknown> = {}) => ({ ...issue(iid), id: 2000 + iid, title: 'Fix the margin',
  author: user('carol'), web_url: `${WEB}/-/merge_requests/${iid}`, source_branch: 'fix', target_branch: 'main',
  source_project_id: 42, target_project_id: 42, sha: 'abc1234def', merged_at: null, closed_at: null,
  merge_when_pipeline_succeeds: false, draft: false, ...fields })
/** The agent's open MR from `branch`. */
export const agentMr = (iid: number, branch: string, fields: Record<string, unknown> = {}) =>
  mr(iid, { author: user('agent-bot'), source_branch: branch, ...fields })
/** An Issue of the companion repository `web` (project id 43). */
export const webIssue = (iid: number, fields: Record<string, unknown> = {}) =>
  issue(iid, { project_id: 43, web_url: `${WEB_REPO}/-/issues/${iid}`, ...fields })
/** An open MR of the companion repository `web`, by carol from branch `fix`. */
export const webMr = (iid: number, fields: Record<string, unknown> = {}) =>
  mr(iid, { project_id: 43, web_url: `${WEB_REPO}/-/merge_requests/${iid}`, source_project_id: 43, target_project_id: 43, ...fields })
/** The agent's open MR of the companion repository `web` from `branch`. */
export const agentWebMr = (iid: number, branch: string, fields: Record<string, unknown> = {}) =>
  webMr(iid, { author: user('agent-bot'), source_branch: branch, ...fields })
/** A note by `username`; `fields` may make it a diff note or a system note. */
export const note = (id: number, username: string, body: string, fields: Record<string, unknown> = {}) => ({ id, body,
  author: user(username, /_bot/.test(username)), created_at: `2026-09-09T00:00:${String(id % 60).padStart(2, '0')}Z`,
  updated_at: `2026-09-09T00:00:${String(id % 60).padStart(2, '0')}Z`, system: false, type: null, noteable_type: 'Issue',
  resolvable: false, ...fields })
export const diffNote = (id: number, username: string, body: string) => note(id, username, body, { type: 'DiffNote', resolvable: true,
  resolved: false, position: { base_sha: 'a', head_sha: 'b', new_path: 'src/render.ts', new_line: 43, old_path: 'src/render.ts', old_line: null } })
/** A discussion of `notes`; one note alone is an individual note unless `threaded`. */
export const discussion = (id: string, notes: unknown[], threaded = notes.length > 1) => ({ id, individual_note: !threaded, notes })

export const refused = (status: number, text: string) => commandError({ stderr: `glab: ${text} (HTTP ${status})`, code: 1 })
type Route = unknown | ((flags: string[]) => unknown)
/**
 * Answers `glab api --hostname gitlab.example.com projects/<id>/<path>` from `routes` by path without its query (`''` for the
 * project), as ndjson for `--paginate`; a missing list is empty and a missing item is 404. A route may be keyed
 * `<projectId> <path>` to answer one repository differently from another. Every Commands instance (including ones scoped by
 * `withRepo` and `withSignal`) runs through the same spy, so the project each call addressed is recorded. Returns the paths
 * read with their queries, and the project, path and flags of each call.
 */
export function glab(_commands: Commands, routes: Record<string, Route>) {
  const reads: string[] = [], calls: { project: number; path: string; flags: string[] }[] = []
  const run = vi.spyOn(Commands.prototype, 'run').mockImplementation(async (_program, args) => {
    const [api, hostname, host, resource = '', ...flags] = args
    if (api !== 'api' || hostname !== '--hostname' || host !== 'gitlab.example.com') throw new Error(`Unexpected glab call ${args.join(' ')}`)
    const target = /^projects\/(\d+)(?:\/(.*))?$/.exec(resource)
    if (!target) throw new Error(`Unexpected GitLab project path ${resource}`)
    const project = Number(target[1])
    const path = target[2] ?? ''
    reads.push(path); calls.push({ project, path, flags })
    const bare = path.split('?')[0]!
    const route = routes[`${project} ${bare}`] ?? routes[bare]
    const paginated = flags.includes('--paginate')
    const value: unknown = typeof route === 'function' ? (route as (flags: string[]) => unknown)(flags)
      : route ?? (paginated || /(notes|discussions|jobs|pipelines|tree)$/.test(bare) ? [] : refused(404, '404 Not Found'))
    if (value instanceof Error) throw value
    if (typeof value === 'string') return value
    return paginated ? (value as unknown[]).map(item => JSON.stringify(item)).join('\n') + '\n' : JSON.stringify(value)
  })
  return { reads, calls, run, bare: () => reads.map(path => path.split('?')[0]) }
}

/**
 * A GitLab Source's context over a real Store in a temporary directory, as tests/sources.spec.ts builds it: the GitLab
 * Source on with `config`, allowed alice, and an Engine with stand-in ports. Close it with `store.close()`.
 */
export function gitlabHost(config: Record<string, unknown> = {}, overrides: Partial<SourceContextDeps> = {}) {
  const store = new Store(join(mkdtempSync(join(tmpdir(), 'gitlab-')), 'db.sqlite'))
  store.saveSettings(SettingsSchema.parse({ eval: { mode: 'auto' }, sources: { gitlab: { enabled: true, config } },
    policy: { sources: { gitlab: { allowed: [{ id: 'alice' }] } } } }))
  const board = new HealthBoard()
  const sources = new SourceRegistry(() => store.settings(), board)
  sources.register(gitlabKind)
  const executor = { start: vi.fn(async () => {}), deliver: vi.fn(async () => {}), stop: vi.fn(async () => {}) }
  const engine = new Engine({ repo: store, scope: sources, policy: () => settingsPolicy(store.settings(), sources),
    assessor: { request: vi.fn(async () => {}) }, executor, outbox: { send: () => {}, status: () => undefined, withdraw: () => {} } })
  const deployment = overrides.deployment ?? testGitlabDeployment()
  const commands = new Commands(() => deployment, {}, new AbortController().signal)
  const receive = vi.fn(async (trigger: Trigger) => { const result = engine.receive(trigger); engine.evaluateDue(); return result })
  const deps: SourceContextDeps = { store, engine, outbox: { send: message => { store.receipts.add(message) } }, commands, sources, deployment,
    ready: Promise.resolve(), configured: () => true, receive, ...overrides }
  return { ...deps, store, engine, executor, commands, receive, board, ctx: sourceContextOf(deps, gitlabKind),
    context: (kind: { kind: string; health: readonly string[] }) => sourceContextOf(deps, kind) }
}
export type GitlabHost = ReturnType<typeof gitlabHost>
/** A Ticket of alice's explicit request, open and working on `name`. */
export const ticket = (id: string, fields: Partial<Ticket> = {}): Ticket => ({ id, title: id, decisionId: `d-${id}`,
  mandate: { strength: 'explicit', policyVersion: '', basis: { via: 'listed' }, actor: { source: 'gitlab', id: 'alice' }, scope: '' },
  channels: [], assignments: [{ id: `a-${id}`, state: 'running', createdAt: '2026-09-01T00:00:00Z' }], inputs: [], undelivered: [],
  createdAt: '2026-09-01T00:00:00Z', updatedAt: '2026-09-01T00:00:00Z', origin: { triggerId: `source-${id}`, triggerIds: [] }, ...fields })
export const execution = (name: string, fields: Partial<Execution> = {}): Execution => ({ name, directory: `/w/${name}`, assignment: '', ...fields })

/**
 * A `glab api` stand-in for a deployment with several GitLab servers, as {@link glab} is for one server: it accepts
 * `--hostname` from `hosts`, records the host and the program it was started from, and looks a route up by
 * `<host> <projectId> <path>`, then `<projectId> <path>`, then `<path>`. A missing list is empty and a missing item is 404.
 */
export function glabServers(_commands: Commands, routes: Record<string, Route>, hosts: readonly string[] = ['gitlab.example.com', 'gitlab.legacy.example.com']) {
  const reads: string[] = [], calls: { host: string; project: number; path: string; flags: string[]; program: string }[] = []
  const run = vi.spyOn(Commands.prototype, 'run').mockImplementation(async (program, args) => {
    const [api, hostname, host, resource = '', ...flags] = args
    if (api !== 'api' || hostname !== '--hostname' || !hosts.includes(host!)) throw new Error(`Unexpected glab call ${args.join(' ')}`)
    const target = /^projects\/(\d+)(?:\/(.*))?$/.exec(resource)
    if (!target) throw new Error(`Unexpected GitLab project path ${resource}`)
    const project = Number(target[1])
    const path = target[2] ?? ''
    reads.push(path); calls.push({ host: host!, project, path, flags, program })
    const bare = path.split('?')[0]!
    const route = bare
      ? routes[`${host} ${project} ${bare}`] ?? routes[`${project} ${bare}`] ?? routes[bare]
      : routes[`${host} ${project}`] ?? routes[`${project}`] ?? routes[bare]
    const paginated = flags.includes('--paginate')
    const value: unknown = typeof route === 'function' ? (route as (flags: string[]) => unknown)(flags)
      : route ?? (paginated || /(notes|discussions|jobs|pipelines|tree)$/.test(bare) ? [] : refused(404, '404 Not Found'))
    if (value instanceof Error) throw value
    if (typeof value === 'string') return value
    return paginated ? (value as unknown[]).map(item => JSON.stringify(item)).join('\n') + '\n' : JSON.stringify(value)
  })
  return { reads, calls, run, bare: () => reads.map(path => path.split('?')[0]) }
}
