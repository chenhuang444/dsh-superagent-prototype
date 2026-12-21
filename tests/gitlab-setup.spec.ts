import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { accountOfRepo, Config, gitlabForRepo, gitlabOf, machineOf, resolveGitlab, setupFields, type Probe } from '../src/deployment.ts'

let dir: string
let path: string
let cli: string
let workerCli: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'gitlab-setup-'))
  mkdirSync(join(dir, 'bin')); mkdirSync(join(dir, 'state', 'worker-bin'), { recursive: true })
  cli = join(dir, 'bin', 'glab')
  workerCli = join(dir, 'bin', 'glab-worker')
  for (const file of [cli, workerCli, join(dir, 'state', 'worker-bin', 'glab')]) { writeFileSync(file, '#!/bin/sh\nexit 1\n'); chmodSync(file, 0o755) }
  // The stale worker shim comes first on PATH and must be skipped.
  path = [join(dir, 'state', 'worker-bin'), join(dir, 'bin')].join(':')
})
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

const machine = () => machineOf(Config({ stateDir: join(dir, 'state'), forge: 'gitlab' }))
const USER = { id: 7, username: 'agent-bot', email: 'agent-bot@example.com', commit_email: 'agent-bot@users.example.com', public_email: null }
const PROJECT = { id: 42, path_with_namespace: 'acme/widgets', default_branch: 'main',
  permissions: { project_access: { access_level: 30 }, group_access: null } }
/**
 * A fake probe answering `glab api --hostname <host> <endpoint>` from `answers`, keyed `<host> <endpoint>` for the agent's glab
 * and `worker <host> <endpoint>` for the worker's; a missing answer fails like glab does.
 */
const fake = (answers: Record<string, unknown>, calls: string[][] = []): Probe => async argv => {
  calls.push(argv)
  const [program, api, flag, host, endpoint, ...rest] = argv
  if ((program !== cli && program !== workerCli) || api !== 'api' || flag !== '--hostname' || rest.length) throw new Error(`unexpected ${argv.join(' ')}`)
  const answer = answers[`${program === workerCli ? 'worker ' : ''}${host} ${endpoint}`]
  if (answer === undefined) throw new Error('glab: 404 Not Found (HTTP 404)')
  return typeof answer === 'string' ? answer : JSON.stringify(answer)
}
const answers = (overrides: Record<string, unknown> = {}) =>
  ({ 'gitlab.example.com user': USER, 'gitlab.example.com projects/acme%2Fwidgets': PROJECT, ...overrides })
const config = { url: 'https://gitlab.example.com', project: 'acme/widgets', cli: 'glab' }
const fails = (code: string, values: Record<string, unknown>, settings: unknown, probe = fake(answers())) =>
  expect(resolveGitlab(machine(), settings, probe, path)).rejects.toMatchObject({ place: 'gitlab', code, values: expect.objectContaining(values) })

describe('GitLab setup', () => {
  it('reads the agent\'s account and the project through the configured host, skipping the worker shims', async () => {
    const calls: string[][] = []
    const deployment = await resolveGitlab(machine(), config, fake(answers(), calls), path)
    expect(calls).toEqual([[cli, 'api', '--hostname', 'gitlab.example.com', 'user'], [cli, 'api', '--hostname', 'gitlab.example.com', 'projects/acme%2Fwidgets'],
      [cli, 'api', '--hostname', 'gitlab.example.com', 'personal_access_tokens/self']])
    expect(deployment).toMatchObject({ forge: 'gitlab', repository: 'acme/widgets',
      gitlab: { cli, url: 'https://gitlab.example.com', host: 'gitlab.example.com', login: 'agent-bot', id: 7, email: 'agent-bot@users.example.com', projectId: 42,
        identity: 'dedicated', trigger: 'agent', accessLevel: 30 },
      account: { kind: 'gitlab', login: 'agent-bot', email: 'agent-bot@users.example.com', repository: 'acme/widgets', web: 'https://gitlab.example.com' } })
    expect(deployment).not.toHaveProperty('github')
    expect(deployment.gitlab).not.toHaveProperty('workerCli')
    // Without companion repositories the catalog holds the primary repository alone, named by its canonical path.
    expect(deployment.repos).toEqual([{ id: 'main', forge: 'gitlab', source: 'gitlab', connection: 'gitlab', project: 'acme/widgets', projectId: 42,
      defaultBranch: 'main', web: 'https://gitlab.example.com' }])
    expect(setupFields('gitlab')).toEqual({ gitlab: ['url', 'project', 'cli', 'identity', 'workerCli', 'trigger', 'repos', 'servers', 'extraRepos'], feishu: ['cli'],
      meego: ['cli', 'profile'] })
  })
  it('keeps the port in the host glab is asked for, and uses the project\'s canonical path and a subgroup', async () => {
    const moved = { ...PROJECT, path_with_namespace: 'acme/platform/widgets' }
    const deployment = await resolveGitlab(machine(), { ...config, url: 'https://gitlab.example.com:8443', project: 'acme/platform/old-widgets' },
      fake({ 'gitlab.example.com:8443 user': USER, 'gitlab.example.com:8443 projects/acme%2Fplatform%2Fold-widgets': moved }), path)
    expect(deployment.repository).toBe('acme/platform/widgets')
    expect(deployment.gitlab).toMatchObject({ url: 'https://gitlab.example.com:8443', host: 'gitlab.example.com:8443' })
  })
  it('takes the commit email, else the account\'s email, else the server\'s noreply address without the port', async () => {
    const email = async (user: object, url = 'https://gitlab.example.com:8443') => {
      const { host } = new URL(url)
      return (await resolveGitlab(machine(), { ...config, url }, fake({ [`${host} user`]: { ...USER, ...user }, [`${host} projects/acme%2Fwidgets`]: PROJECT }), path)).account.email
    }
    expect(await email({})).toBe('agent-bot@users.example.com')
    expect(await email({ commit_email: '' })).toBe('agent-bot@example.com')
    expect(await email({ commit_email: null, email: undefined })).toBe('7-agent-bot@users.noreply.gitlab.example.com')
  })
  it('accepts Developer access from the project or its group, whichever is higher', async () => {
    const access = (project_access: object | null, group_access: object | null) =>
      resolveGitlab(machine(), config, fake(answers({ 'gitlab.example.com projects/acme%2Fwidgets': { ...PROJECT, permissions: { project_access, group_access } } })), path)
    await expect(access(null, { access_level: 40 })).resolves.toMatchObject({ repository: 'acme/widgets', gitlab: { accessLevel: 40 } })
    await expect(access({ access_level: 20 }, { access_level: 30 })).resolves.toMatchObject({ repository: 'acme/widgets' })
    await expect(access({ access_level: 20 }, { access_level: 10 })).rejects.toMatchObject({ code: 'gitlabProjectReadOnly' })
    await expect(access(null, null)).rejects.toMatchObject({ code: 'gitlabProjectReadOnly' })
  })
  it('names what setup needs, in order, and where it is set', async () => {
    await fails('gitlabUrlUnset', {}, { project: 'acme/widgets', cli: 'glab' })
    await fails('gitlabProjectUnset', {}, { url: config.url, cli: 'glab' })
    await fails('gitlabCliUnset', {}, { url: config.url, project: config.project })
    await fails('gitlabCliMissing', { output: `${join(dir, 'missing')} is not an executable file` }, { ...config, cli: join(dir, 'missing') })
    await fails('gitlabCliMissing', { output: 'bin/glab must be a command name or an absolute path' }, { ...config, cli: 'bin/glab' })
    await fails('gitlabCliSignedOut', { host: 'gitlab.example.com', output: 'glab: 404 Not Found (HTTP 404)' }, config, fake(answers({ 'gitlab.example.com user': undefined })))
    await fails('gitlabNoAccount', { host: 'gitlab.example.com' }, config, fake(answers({ 'gitlab.example.com user': 'not json' })))
    await fails('gitlabNoAccount', {}, config, fake(answers({ 'gitlab.example.com user': { id: 7 } })))
    await fails('gitlabProjectUnreadable', { account: 'agent-bot', project: 'acme/widgets', output: 'glab: 404 Not Found (HTTP 404)' }, config,
      fake(answers({ 'gitlab.example.com projects/acme%2Fwidgets': undefined })))
    await fails('gitlabProjectUnreported', { project: 'acme/widgets' }, config, fake(answers({ 'gitlab.example.com projects/acme%2Fwidgets': { id: 42 } })))
    await fails('gitlabProjectReadOnly', { account: 'agent-bot', project: 'acme/widgets' }, config,
      fake(answers({ 'gitlab.example.com projects/acme%2Fwidgets': { ...PROJECT, permissions: { project_access: { access_level: 20 }, group_access: null } } })))
  })
  it('reads a dedicated token\'s expiry and whether the account is a bot, and never fails on the token read', async () => {
    const bot = { ...USER, username: 'project_42_bot_abc', bot: true }
    const read = (token: unknown) => resolveGitlab(machine(), config,
      fake(answers({ 'gitlab.example.com user': bot, 'gitlab.example.com personal_access_tokens/self': token })), path)
    expect((await read({ scopes: ['api'], expires_at: '2027-03-01' })).gitlab).toMatchObject({ login: 'project_42_bot_abc', bot: true, expiresAt: '2027-03-01' })
    expect((await read({ scopes: ['api'], expires_at: null })).gitlab).not.toHaveProperty('expiresAt')
    expect((await read(undefined)).gitlab).not.toHaveProperty('expiresAt')
    expect((await read('not json')).gitlab).toMatchObject({ bot: true })
  })
  it('refuses an address with a path or trailing slash and a project without a group', async () => {
    for (const url of ['http://gitlab.example.com', 'https://gitlab.example.com/', 'https://gitlab.example.com/gitlab', 'gitlab.example.com']) {
      await expect(resolveGitlab(machine(), { ...config, url }, fake(answers()), path)).rejects.toThrow('https://host[:port]')
    }
    for (const project of ['widgets', 'acme/', '/acme/widgets', 'acme/wid gets']) {
      await expect(resolveGitlab(machine(), { ...config, project }, fake(answers()), path)).rejects.toThrow('group/name')
    }
  })
  describe('companion repositories', () => {
    const WEB = { id: 43, path_with_namespace: 'acme/web', default_branch: 'main',
      permissions: { project_access: { access_level: 30 }, group_access: null } }
    const withRepos = (repos: unknown[], extra: Record<string, unknown> = {}) => ({ ...config, repos, ...extra })
    const answersWithWeb = (overrides: Record<string, unknown> = {}) => answers({ 'gitlab.example.com projects/acme%2Fweb': WEB, ...overrides })
    const companionFails = (code: string, values: Record<string, unknown>, repos: unknown[], probe: Probe) =>
      expect(resolveGitlab(machine(), withRepos(repos), probe, path)).rejects.toMatchObject({ place: 'gitlab', code, values: expect.objectContaining(values) })
    it('resolves companions after the primary, canonicalizing each and keeping its description and prepare/cleanup overrides', async () => {
      const calls: string[][] = []
      const moved = { ...WEB, path_with_namespace: 'acme/platform/web', default_branch: 'develop' }
      const deployment = await resolveGitlab(machine(), withRepos([{ id: 'web', project: 'acme/old-web', description: '  Frontend web app  ',
        prepare: 'npm ci', cleanup: 'npm run clean' }]),
      fake(answers({ 'gitlab.example.com projects/acme%2Fold-web': moved }), calls), path)
      expect(calls.map(argv => argv[4])).toEqual(['user', 'projects/acme%2Fwidgets', 'projects/acme%2Fold-web', 'personal_access_tokens/self'])
      expect(deployment.repository).toBe('acme/widgets')
      expect(deployment.repos).toEqual([
        { id: 'main', forge: 'gitlab', source: 'gitlab', connection: 'gitlab', project: 'acme/widgets', projectId: 42, defaultBranch: 'main', web: 'https://gitlab.example.com' },
        { id: 'web', forge: 'gitlab', source: 'gitlab', connection: 'gitlab', project: 'acme/platform/web', projectId: 43, defaultBranch: 'develop',
          web: 'https://gitlab.example.com', description: 'Frontend web app', prepare: 'npm ci', cleanup: 'npm run clean' },
      ])
      expect(deployment.gitlab).toMatchObject({ projectId: 42, accessLevel: 30 })
      expect(deployment.account).toMatchObject({ repository: 'acme/widgets' })
    })
    it('drops empty description and prepare/cleanup overrides so the global ones apply, and keeps an unreported default branch out', async () => {
      const noBranch = { ...WEB, default_branch: null }
      const deployment = await resolveGitlab(machine(), withRepos([{ id: 'web', project: 'acme/web', description: '', prepare: '', cleanup: '  ' }]),
        fake(answersWithWeb({ 'gitlab.example.com projects/acme%2Fweb': noBranch })), path)
      expect(deployment.repos[1]).toEqual({ id: 'web', forge: 'gitlab', source: 'gitlab', connection: 'gitlab', project: 'acme/web', projectId: 43, web: 'https://gitlab.example.com' })
    })
    it('verifies Developer access on each companion and names the repository in setup errors', async () => {
      const repos = [{ id: 'web', project: 'acme/web' }]
      await companionFails('gitlabRepoUnreadable', { account: 'agent-bot', project: 'acme/web', repo: 'web', output: 'glab: 404 Not Found (HTTP 404)' },
        repos, fake(answers()))
      await companionFails('gitlabRepoUnreported', { project: 'acme/web', repo: 'web' }, repos,
        fake(answers({ 'gitlab.example.com projects/acme%2Fweb': { id: 43 } })))
      await companionFails('gitlabRepoReadOnly', { account: 'agent-bot', project: 'acme/web', repo: 'web' }, repos,
        fake(answersWithWeb({ 'gitlab.example.com projects/acme%2Fweb': { ...WEB, permissions: { project_access: { access_level: 20 }, group_access: null } } })))
      // Group-level Developer access counts too.
      await expect(resolveGitlab(machine(), withRepos(repos), fake(answers({ 'gitlab.example.com projects/acme%2Fweb':
        { ...WEB, permissions: { project_access: null, group_access: { access_level: 40 } } } })), path))
        .resolves.toMatchObject({ repos: [{ id: 'main' }, { id: 'web' }] })
    })
    it('refuses reserved and repeated ids, and projects repeating the primary or each other, before probing companions', async () => {
      const reserved = 'main, ci, issues, merge_requests, commits'
      // merge_requests has an underscore, which the id pattern refuses before the reserved check; the rest reach it.
      for (const id of ['main', 'ci', 'issues', 'commits']) {
        const calls: string[][] = []
        await expect(resolveGitlab(machine(), withRepos([{ id, project: 'acme/web' }]), fake(answers(), calls), path))
          .rejects.toMatchObject({ place: 'gitlab', code: 'gitlabRepoReservedId', values: { repo: id, reserved } })
        expect(calls.map(argv => argv[4])).toEqual(['user', 'projects/acme%2Fwidgets'])
      }
      await companionFails('gitlabRepoDuplicateId', { repo: 'web' },
        [{ id: 'web', project: 'acme/one' }, { id: 'web', project: 'acme/two' }], fake(answers()))
      // Same project as the primary, compared without case.
      for (const project of ['acme/widgets', 'ACME/Widgets']) {
        await companionFails('gitlabRepoDuplicateProject', { project, repo: 'web' }, [{ id: 'web', project }], fake(answers()))
      }
      await companionFails('gitlabRepoDuplicateProject', { project: 'acme/shared', repo: 'b' },
        [{ id: 'a', project: 'acme/shared' }, { id: 'b', project: 'acme/shared' }], fake(answers()))
      // Paths are compared after canonicalization: a renamed project landing on the primary or on another companion is a duplicate.
      await companionFails('gitlabRepoDuplicateProject', { project: 'acme/widgets', repo: 'web' }, [{ id: 'web', project: 'acme/old' }],
        fake(answers({ 'gitlab.example.com projects/acme%2Fold': { ...WEB, path_with_namespace: 'acme/widgets' } })))
      await companionFails('gitlabRepoDuplicateProject', { project: 'acme/shared', repo: 'b' },
        [{ id: 'a', project: 'acme/shared' }, { id: 'b', project: 'acme/old' }],
        fake(answers({ 'gitlab.example.com projects/acme%2Fold': { ...WEB, path_with_namespace: 'acme/shared' },
          'gitlab.example.com projects/acme%2Fshared': { ...WEB, id: 44, path_with_namespace: 'acme/shared' } })))
      // A companion whose path moved onto a later companion's configured path is caught when that later one is probed.
      await companionFails('gitlabRepoDuplicateProject', { project: 'acme/shared', repo: 'b' },
        [{ id: 'a', project: 'acme/old' }, { id: 'b', project: 'acme/shared' }],
        fake(answers({ 'gitlab.example.com projects/acme%2Fold': { ...WEB, path_with_namespace: 'acme/shared' },
          'gitlab.example.com projects/acme%2Fshared': { ...WEB, id: 44, path_with_namespace: 'acme/shared' } })))
    })
    it('checks companion projects before the worker and token checks in personal mode', async () => {
      const personal = { ...config, identity: 'personal', workerCli: 'glab-worker', trigger: 'bot', repos: [{ id: 'web', project: 'acme/web' }] }
      const calls: string[][] = []
      const tokens = answers({ 'worker gitlab.example.com user': USER, 'gitlab.example.com projects/acme%2Fweb': WEB,
        'gitlab.example.com personal_access_tokens/self': { scopes: ['api'], expires_at: '2027-02-01' },
        'worker gitlab.example.com personal_access_tokens/self': { scopes: ['read_api', 'write_repository'], expires_at: '2027-01-15' } })
      const deployment = await resolveGitlab(machine(), personal, fake(tokens, calls), path)
      expect(calls.map(argv => `${argv[0] === workerCli ? 'worker' : 'agent'} ${argv[4]}`)).toEqual(['agent user', 'agent projects/acme%2Fwidgets',
        'agent projects/acme%2Fweb', 'worker user', 'agent personal_access_tokens/self', 'worker personal_access_tokens/self'])
      expect(deployment.repos).toHaveLength(2)
    })
    it('validates companion ids, projects, sizes and count in the configuration schema, and accepts ten repositories', async () => {
      const bad = async (repos: unknown[]) => expect(resolveGitlab(machine(), withRepos(repos), fake(answers()), path)).rejects.toThrow()
      for (const id of ['Web', '1web', 'web_x', 'web!', 'a'.repeat(33), '']) await bad([{ id, project: 'acme/web' }])
      for (const project of ['web', 'acme/', '/acme/web', 'acme/wid gets']) await bad([{ id: 'web', project }])
      await bad([{ id: 'web', project: 'acme/web', description: 'x'.repeat(501) }])
      await bad([{ id: 'web', project: 'acme/web', prepare: 'x'.repeat(4001) }])
      await bad(Array.from({ length: 11 }, (_, index) => ({ id: `repo${index}`, project: `acme/repo${index}` })))
      const repos = Array.from({ length: 10 }, (_, index) => ({ id: `repo-${index}`, project: `acme/repo${index}` }))
      const many = Object.fromEntries(repos.map((repo, index) => [`gitlab.example.com projects/${encodeURIComponent(repo.project)}`,
        { ...WEB, id: 50 + index, path_with_namespace: repo.project }]))
      const deployment = await resolveGitlab(machine(), withRepos(repos), fake(answers(many)), path)
      expect(deployment.repos.map(repo => repo.id)).toEqual(['main', ...repos.map(repo => repo.id)])
      expect(deployment.repos.at(-1)).toMatchObject({ id: 'repo-9', project: 'acme/repo9', projectId: 59 })
    })
  })
  describe('personal mode', () => {
    const personal = { ...config, identity: 'personal', workerCli: 'glab-worker', trigger: 'bot' }
    const TOKEN = { scopes: ['api'], expires_at: '2027-02-01' }
    const WORKER = { scopes: ['read_api', 'write_repository'], expires_at: '2027-01-15' }
    const tokens = (overrides: Record<string, unknown> = {}) => answers({ 'worker gitlab.example.com user': USER,
      'gitlab.example.com personal_access_tokens/self': TOKEN, 'worker gitlab.example.com personal_access_tokens/self': WORKER, ...overrides })
    it('checks the worker\'s glab and both tokens, and records when they expire', async () => {
      const calls: string[][] = []
      const deployment = await resolveGitlab(machine(), personal, fake(tokens(), calls), path)
      expect(deployment.gitlab).toEqual({ cli, url: 'https://gitlab.example.com', host: 'gitlab.example.com', login: 'agent-bot', id: 7,
        email: 'agent-bot@users.example.com', projectId: 42, identity: 'personal', trigger: 'bot', accessLevel: 30, workerCli,
        expiresAt: '2027-02-01', workerExpiresAt: '2027-01-15' })
      expect(calls.map(argv => `${argv[0] === workerCli ? 'worker' : 'agent'} ${argv[4]}`)).toEqual(['agent user', 'agent projects/acme%2Fwidgets',
        'worker user', 'agent personal_access_tokens/self', 'worker personal_access_tokens/self'])
      // read_repository and read_user are allowed on the worker's token besides the two it needs.
      await expect(resolveGitlab(machine(), personal, fake(tokens({ 'worker gitlab.example.com personal_access_tokens/self':
        { scopes: ['read_user', 'read_repository', 'read_api', 'write_repository'], expires_at: null } })), path))
        .resolves.toMatchObject({ gitlab: { workerCli, expiresAt: '2027-02-01' } })
    })
    it('skips the token checks where GitLab cannot report a token, and says so', async () => {
      const old = await resolveGitlab(machine(), personal, fake(tokens({ 'gitlab.example.com personal_access_tokens/self': undefined,
        'worker gitlab.example.com personal_access_tokens/self': undefined })), path)
      expect(old.gitlab).toMatchObject({ workerCli, tokenUnchecked: true })
      expect(old.gitlab).not.toHaveProperty('expiresAt')
      const unparsed = await resolveGitlab(machine(), personal, fake(tokens({ 'worker gitlab.example.com personal_access_tokens/self': 'not json' })), path)
      expect(unparsed.gitlab).toMatchObject({ expiresAt: '2027-02-01', tokenUnchecked: true })
      expect(unparsed.gitlab).not.toHaveProperty('workerExpiresAt')
    })
    it('names what personal mode needs of the worker\'s glab and the tokens', async () => {
      // A project access token's bot user is never a person's own account.
      await fails('gitlabPersonalBot', { account: 'project_42_bot_abc' }, personal,
        fake(tokens({ 'gitlab.example.com user': { ...USER, username: 'project_42_bot_abc', bot: true } })))
      await fails('gitlabWorkerCliUnset', {}, { ...personal, workerCli: '' }, fake(tokens()))
      await fails('gitlabWorkerCliMissing', { output: 'glab-missing is not an executable file on PATH' }, { ...personal, workerCli: 'glab-missing' }, fake(tokens()))
      await fails('gitlabWorkerCliSignedOut', { host: 'gitlab.example.com', output: 'glab: 404 Not Found (HTTP 404)' }, personal,
        fake(tokens({ 'worker gitlab.example.com user': undefined })))
      await fails('gitlabWorkerOtherAccount', { account: 'agent-bot', worker: 'someone' }, personal,
        fake(tokens({ 'worker gitlab.example.com user': { ...USER, id: 8, username: 'someone' } })))
      await fails('gitlabHostScopes', { scopes: 'read_api, write_repository' }, personal,
        fake(tokens({ 'gitlab.example.com personal_access_tokens/self': WORKER })))
      await fails('gitlabWorkerScopes', { extra: 'api', missing: 'none' }, personal,
        fake(tokens({ 'worker gitlab.example.com personal_access_tokens/self': { scopes: ['api', 'read_api', 'write_repository'] } })))
      await fails('gitlabWorkerScopes', { extra: 'none', missing: 'write_repository' }, personal,
        fake(tokens({ 'worker gitlab.example.com personal_access_tokens/self': { scopes: ['read_api'] } })))
      const failing: Probe = async argv => {
        if (argv[4] === 'personal_access_tokens/self') throw new Error('glab: 500 Internal Server Error (HTTP 500)')
        return fake(tokens())(argv)
      }
      await fails('gitlabTokenUnreadable', { host: 'gitlab.example.com', output: 'glab: 500 Internal Server Error (HTTP 500)' }, personal, failing)
    })
    it('keeps a dedicated account\'s setup as it was, whatever the worker settings say', async () => {
      const calls: string[][] = []
      const deployment = await resolveGitlab(machine(), { ...config, workerCli: 'glab-worker' }, fake(answers(), calls), path)
      expect(calls).toHaveLength(3)
      expect(deployment.gitlab).toMatchObject({ identity: 'dedicated', trigger: 'agent' })
      expect(deployment.gitlab).not.toHaveProperty('workerCli')
    })
  })
})


describe('additional GitLab servers', () => {
  const OLD_URL = 'https://gitlab.legacy.example.com'
  const OLD_HOST = 'gitlab.legacy.example.com'
  const OLD_USER = { id: 9, username: 'legacy-bot', email: 'legacy-bot@legacy.example.com', commit_email: 'legacy-bot@legacy.example.com', public_email: null }
  const OLD_PROJECT = { id: 101, path_with_namespace: 'legacy/app', default_branch: 'main',
    permissions: { project_access: { access_level: 30 }, group_access: null } }
  const OLD_WEB = { id: 102, path_with_namespace: 'legacy/web', default_branch: 'main',
    permissions: { project_access: { access_level: 30 }, group_access: null } }
  const WEB = { id: 43, path_with_namespace: 'acme/web', default_branch: 'main',
    permissions: { project_access: { access_level: 30 }, group_access: null } }
  const server = (overrides: Record<string, unknown> = {}) => ({ id: 'legacy', url: OLD_URL, project: 'legacy/app', cli: 'glab', ...overrides })
  const withServers = (extra: Record<string, unknown> = {}) => ({ ...config, repos: [{ id: 'web', project: 'acme/web' }],
    servers: [server()], extraRepos: [{ id: 'legacy-web', connection: 'legacy', project: 'legacy/web', description: 'Legacy frontend' }], ...extra })
  const twoAnswers = (overrides: Record<string, unknown> = {}) => ({ ...answers(),
    'gitlab.example.com projects/acme%2Fweb': WEB, 'gitlab.example.com personal_access_tokens/self': { scopes: ['api'], expires_at: '2027-02-01' },
    [`${OLD_HOST} user`]: OLD_USER, [`${OLD_HOST} projects/legacy%2Fapp`]: OLD_PROJECT, [`${OLD_HOST} projects/legacy%2Fweb`]: OLD_WEB,
    [`${OLD_HOST} personal_access_tokens/self`]: { scopes: ['api'], expires_at: null }, ...overrides })
  const fakeTwo = (values: Record<string, unknown> = twoAnswers(), calls: string[][] = []): Probe => async argv => {
    calls.push(argv)
    const [program, api, flag, host, endpoint, ...rest] = argv
    if ((program !== cli && program !== workerCli) || api !== 'api' || flag !== '--hostname' || rest.length) throw new Error(`unexpected ${argv.join(' ')}`)
    const answer = values[`${program === workerCli ? 'worker ' : ''}${host} ${endpoint}`]
    if (answer === undefined) throw new Error('glab: 404 Not Found (HTTP 404)')
    return typeof answer === 'string' ? answer : JSON.stringify(answer)
  }
  it('resolves additional servers with their own account, projects, glab and web address, after the primary server', async () => {
    const calls: string[][] = []
    const deployment = await resolveGitlab(machine(), withServers({ servers: [server({ description: 'Legacy app', prepare: 'prepare-legacy', cleanup: 'cleanup-legacy' })] }),
      fakeTwo(twoAnswers(), calls), path)
    expect(calls.map(argv => argv[4])).toEqual(['user', 'projects/acme%2Fwidgets', 'projects/acme%2Fweb', 'personal_access_tokens/self',
      'user', 'projects/legacy%2Fapp', 'projects/legacy%2Fweb', 'personal_access_tokens/self'])
    expect(deployment).toMatchObject({ forge: 'gitlab', repository: 'acme/widgets', forges: ['gitlab'],
      account: { kind: 'gitlab', login: 'agent-bot', repository: 'acme/widgets', web: 'https://gitlab.example.com' },
      gitlab: { login: 'agent-bot', projectId: 42 },
      gitlabAccounts: { legacy: { cli, url: OLD_URL, host: OLD_HOST, login: 'legacy-bot', id: 9, email: 'legacy-bot@legacy.example.com',
        projectId: 101, identity: 'dedicated', trigger: 'agent', accessLevel: 30 } } })
    expect(deployment.connections).toEqual([
      { id: 'gitlab', forge: 'gitlab', source: 'gitlab', web: 'https://gitlab.example.com',
        account: { kind: 'gitlab', login: 'agent-bot', email: 'agent-bot@users.example.com', repository: 'acme/widgets', web: 'https://gitlab.example.com' } },
      { id: 'legacy', forge: 'gitlab', source: 'gitlab', web: OLD_URL,
        account: { kind: 'gitlab', login: 'legacy-bot', email: 'legacy-bot@legacy.example.com', repository: 'legacy/app', web: OLD_URL } },
    ])
    expect(deployment.repos).toEqual([
      { id: 'main', forge: 'gitlab', source: 'gitlab', connection: 'gitlab', project: 'acme/widgets', projectId: 42, defaultBranch: 'main', web: 'https://gitlab.example.com' },
      { id: 'web', forge: 'gitlab', source: 'gitlab', connection: 'gitlab', project: 'acme/web', projectId: 43, defaultBranch: 'main', web: 'https://gitlab.example.com' },
      { id: 'legacy', forge: 'gitlab', source: 'gitlab', connection: 'legacy', project: 'legacy/app', projectId: 101, defaultBranch: 'main', web: OLD_URL,
        description: 'Legacy app', prepare: 'prepare-legacy', cleanup: 'cleanup-legacy' },
      { id: 'legacy-web', forge: 'gitlab', source: 'gitlab', connection: 'legacy', project: 'legacy/web', projectId: 102, defaultBranch: 'main', web: OLD_URL,
        description: 'Legacy frontend' },
    ])
    // Every repository resolves to its own server's account, while a bare gitlabOf still names the primary account.
    expect(gitlabOf(deployment, 'legacy')).toEqual(deployment.gitlabAccounts!.legacy)
    expect(gitlabOf(deployment)).toBe(deployment.gitlab)
    expect(gitlabForRepo(deployment, deployment.repos[2]!)).toEqual(deployment.gitlabAccounts!.legacy)
    expect(accountOfRepo(deployment, deployment.repos[2]!)).toMatchObject({ kind: 'gitlab', login: 'legacy-bot', email: 'legacy-bot@legacy.example.com',
      repository: 'legacy/app', web: OLD_URL })
    expect(accountOfRepo(deployment, deployment.repos[0]!)).toMatchObject({ login: 'agent-bot', repository: 'acme/widgets' })
  })
  it('allows the same project path on different servers, which are different projects', async () => {
    const deployment = await resolveGitlab(machine(), withServers({ servers: [server({ project: 'acme/widgets' })], extraRepos: [] }),
      fakeTwo(twoAnswers({ [`${OLD_HOST} projects/acme%2Fwidgets`]: { ...OLD_PROJECT, path_with_namespace: 'acme/widgets' } })), path)
    expect(deployment.repos.map(repo => [repo.id, repo.project, repo.web])).toEqual([
      ['main', 'acme/widgets', 'https://gitlab.example.com'], ['web', 'acme/web', 'https://gitlab.example.com'],
      ['legacy', 'acme/widgets', OLD_URL]])
  })
  it('checks each additional server\'s identity, worker glab and trigger separately', async () => {
    const personal = server({ identity: 'personal', workerCli: 'glab-worker', trigger: 'legacybot' })
    const calls: string[][] = []
    const values = twoAnswers({ [`${OLD_HOST} personal_access_tokens/self`]: { scopes: ['api'], expires_at: '2027-03-01' },
      [`worker ${OLD_HOST} user`]: OLD_USER, [`worker ${OLD_HOST} personal_access_tokens/self`]: { scopes: ['read_api', 'write_repository'], expires_at: '2027-01-02' } })
    const deployment = await resolveGitlab(machine(), withServers({ servers: [personal], extraRepos: [] }), fakeTwo(values, calls), path)
    expect(deployment.gitlabAccounts!.legacy).toMatchObject({ identity: 'personal', trigger: 'legacybot', workerCli,
      expiresAt: '2027-03-01', workerExpiresAt: '2027-01-02' })
    expect(deployment.gitlab).toMatchObject({ identity: 'dedicated' })
    expect(calls.map(argv => `${argv[0] === workerCli ? 'worker' : 'agent'} ${argv[3]} ${argv[4]}`)).toEqual([
      'agent gitlab.example.com user', 'agent gitlab.example.com projects/acme%2Fwidgets', 'agent gitlab.example.com projects/acme%2Fweb',
      'agent gitlab.example.com personal_access_tokens/self', 'agent gitlab.legacy.example.com user',
      'agent gitlab.legacy.example.com projects/legacy%2Fapp', 'worker gitlab.legacy.example.com user',
      'agent gitlab.legacy.example.com personal_access_tokens/self', 'worker gitlab.legacy.example.com personal_access_tokens/self'])
  })
  it('refuses bad server ids, hosts, connections and repository ids before polling', async () => {
    const bad = (configValue: Record<string, unknown>, code: string, values: Record<string, unknown> = {}) =>
      expect(resolveGitlab(machine(), configValue, fakeTwo(), path)).rejects.toMatchObject({ place: 'gitlab', code, values: expect.objectContaining(values) })
    const withBase = (servers: unknown[], extraRepos: unknown[] = []) => ({ ...config, servers, extraRepos })
    await bad(withBase([server({ id: 'main' })]), 'gitlabServerReservedId', { server: 'main', reserved: 'main, ci, issues, merge_requests, commits, gitlab' })
    await bad(withBase([server({ id: 'gitlab' })]), 'gitlabServerReservedId', { server: 'gitlab' })
    await bad(withBase([server(), server({ url: 'https://gitlab.other.example.com' })]), 'gitlabServerDuplicateId', { server: 'legacy' })
    await bad(withBase([server(), server({ id: 'legacy-2' })]), 'gitlabServerDuplicateHost', { host: OLD_HOST, server: 'legacy-2' })
    await bad(withServers({ extraRepos: [{ id: 'legacy-web', connection: 'unknown', project: 'legacy/web' }] }), 'gitlabRepoUnknownConnection',
      { repo: 'legacy-web', connection: 'unknown', servers: 'legacy' })
    await bad(withServers({ repos: [{ id: 'legacy', project: 'acme/web' }] }), 'gitlabRepoDuplicateId', { repo: 'legacy' })
    await bad(withServers({ repos: [], extraRepos: [{ id: 'legacy', connection: 'legacy', project: 'legacy/web' }] }), 'gitlabRepoDuplicateId', { repo: 'legacy' })
    await bad(withServers({ extraRepos: [{ id: 'web', connection: 'legacy', project: 'legacy/web' }] }), 'gitlabRepoDuplicateId', { repo: 'web' })
  })
  it('names an additional server\'s missing settings and unreadable project', async () => {
    const bad = (configValue: Record<string, unknown>, expected: { code: string; values: Record<string, unknown> }) =>
      expect(resolveGitlab(machine(), configValue, fakeTwo(), path)).rejects.toMatchObject({ place: 'gitlab', code: expected.code,
        values: expect.objectContaining(expected.values) })
    await bad(withServers({ servers: [server({ url: '' })] }), { code: 'gitlabServerUrlUnset', values: { server: 'legacy' } })
    await bad(withServers({ servers: [server({ project: '' })] }), { code: 'gitlabServerProjectUnset', values: { server: 'legacy' } })
    await bad(withServers({ servers: [server({ cli: '' })] }), { code: 'gitlabServerCliUnset', values: { server: 'legacy' } })
    await bad(withServers({ servers: [server({ cli: 'missing-glab' })] }), { code: 'gitlabServerCliMissing', values: { server: 'legacy' } })
    await bad(withServers({ servers: [server()], extraRepos: [{ id: 'legacy-web', connection: 'legacy', project: 'legacy/app' }] }),
      { code: 'gitlabRepoDuplicateProject', values: { project: 'legacy/app', repo: 'legacy-web', host: OLD_HOST, server: 'legacy' } })
    const readOnly = twoAnswers({ [`${OLD_HOST} projects/legacy%2Fapp`]: { ...OLD_PROJECT, permissions: { project_access: { access_level: 20 }, group_access: null } } })
    await expect(resolveGitlab(machine(), withServers({ servers: [server()], extraRepos: [] }), fakeTwo(readOnly), path)).rejects.toMatchObject({
      place: 'gitlab', code: 'gitlabProjectReadOnly', values: expect.objectContaining({ account: 'legacy-bot', project: 'legacy/app', host: OLD_HOST, server: 'legacy' }) })
  })
})
