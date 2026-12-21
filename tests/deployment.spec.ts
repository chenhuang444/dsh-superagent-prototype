import { execFile } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Config, SETUP_FIELDS, executable, machineOf, primaryRepo, repoForTicket, repoOf, resolveDeployment, resolveFeishuBot, resolveMeego, setupFields, type Deployment, type Machine, type Probe } from '../src/deployment.ts'
import { setupChanged } from '../src/app/setup.ts'
import { SettingsSchema } from '../src/policy.ts'
import { testDeployment, testGitlabDeployment, testMultiRepoDeployment, testRepo } from './fixtures/deployment.ts'
import { gitEnv } from './fixtures/git.ts'

const exec = promisify(execFile)
let dir: string
let path: string
const program = (file: string, body = ''): string => { writeFileSync(file, `#!/bin/sh\n${body}\n`); chmodSync(file, 0o755); return file }
/** Fake gh CLI signed in as `login` with configurable push access to acme/widgets (including its former name acme/gadgets). */
const gh = (file: string, login: string, push = true): string => program(file, `case "$*" in\n  "api user") echo '{"login":"${login}","id":7}' ;;\n  "api repos/acme/"*" --jq {name: .full_name, push: .permissions.push}") echo '{"name":"acme/widgets","push":${push}}' ;;\n  *) exit 1 ;;\nesac`)
/** Fake lark-cli script body returning canned auth, strict-mode, and bot info responses. */
const lark = (status: object, mode = 'bot', bot: object = { bot: { open_id: 'ou_bot', app_name: 'Widgets Bot' }, code: 0 }): string =>
  `case "$*" in\n  "auth status") echo '${JSON.stringify(status)}' ;;\n  "config strict-mode") echo 'strict-mode: ${mode} (source: profile)' ;;\n  "api GET /open-apis/bot/v3/info --as bot --format ndjson") echo '${JSON.stringify(bot)}' ;;\nesac`
const minimal = (overrides: Record<string, unknown> = {}) => ({ stateDir: join(dir, 'state'), ...overrides })
const machine = (overrides: Partial<Machine> = {}): Machine => ({ ...machineOf(Config(minimal())), ...overrides })
/** Runs commands like worker shells do, but locally: the stand-ins first on PATH, then the system's git. */
const probe: Probe = async argv => (await exec(argv[0]!, argv.slice(1), { env: { PATH: path, HOME: dir } })).stdout
const setupError = (place: string, code: string, values: Record<string, unknown> = {}) => expect.objectContaining({ place, code, values: expect.objectContaining(values) })

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'deployment-'))
  mkdirSync(join(dir, 'bin')); mkdirSync(join(dir, 'state', 'worker-bin'), { recursive: true }); mkdirSync(join(dir, 'widgets', 'src'), { recursive: true })
  path = [join(dir, 'state-link', 'worker-bin'), `${join(dir, 'state', 'worker-bin')}/`, join(dir, 'bin'), '/usr/bin', '/bin'].join(':')
  gh(join(dir, 'bin', 'gh'), 'Agent-Bot')
  program(join(dir, 'bin', 'lark-cli'), lark({ appId: 'cli_bot', brand: 'lark', identities: { bot: { status: 'ready' } } }))
  // Stale worker shims with the same binary name must be skipped regardless of PATH normalization or symlinks.
  program(join(dir, 'state', 'worker-bin', 'gh'))
  symlinkSync(join(dir, 'state'), join(dir, 'state-link'))
  await exec('git', ['init', '-q', join(dir, 'widgets')], { env: gitEnv() })
  await exec('git', ['-C', join(dir, 'widgets'), 'remote', 'add', 'origin', 'git@github.com:acme/widgets.git'], { env: gitEnv() })
})
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

// Setup spawns CLI subprocesses that can take several seconds when tests run in parallel.
vi.setConfig({ testTimeout: 30_000 })

describe('configuration schema', () => {
  it('requires only the state directory and reads the editable fields through references', () => {
    expect(() => Config({})).toThrow('stateDir')
    const read = machineOf(Config({ stateDir: join(dir, 'state') }))
    // Limits are volatile references that the loader updates in place and callers read when used.
    expect({ ...read, promptMaxChars: read.promptMaxChars.get(), admissionContextMaxPages: read.admissionContextMaxPages.get(),
      admissionContextTimeoutMs: read.admissionContextTimeoutMs.get() })
      .toEqual({ stateDir: join(dir, 'state'), promptMaxChars: 100000, admissionContextMaxPages: 10, admissionContextTimeoutMs: 15000, forge: 'github' })
    expect(() => Config(minimal({ stateDir: 'relative/dir' }))).toThrow()
    expect(() => Config(minimal({ stateDir: '~/dir' }))).toThrow()
  })
  it('selects one code host, GitHub when the configuration names none, and refuses any other', () => {
    expect(machineOf(Config({ stateDir: join(dir, 'state') })).forge).toBe('github')
    expect(machineOf(Config({ stateDir: join(dir, 'state'), forge: 'gitlab' })).forge).toBe('gitlab')
    expect(() => Config({ stateDir: join(dir, 'state'), forge: 'gitea' as never })).toThrow()
    expect(() => machineOf({ ...Config({ stateDir: join(dir, 'state') }), forge: 'gitea' } as never)).toThrow('forge takes only github or gitlab or gerrit')
  })
  it('names keys the configuration does not define, and where the values of older keys live now', () => {
    const raw = minimal({ repository: 'acme/widgets', repositoryPath: '/srv/widgets', blockedCommands: [], author: { name: 'Alice' }, extra: 1 })
    expect(() => machineOf(Config(raw))).toThrow('keys it does not use: repository (now on the GitHub Source), repositoryPath (now in the prepare command of the Execution settings), blockedCommands (now in the Execution settings), author (now prompt text), extra;')
  })
})

describe('setup fields', () => {
  const settings = (sources: Record<string, Record<string, unknown>>) =>
    SettingsSchema.parse({ sources: Object.fromEntries(Object.entries(sources).map(([id, config]) => [id, { enabled: true, config }])) })
  it('restart only for the fields of the deployment\'s forge, of Feishu and of Feishu Project', () => {
    const before = settings({ github: { repository: 'acme/widgets', cli: 'gh' }, gitlab: { url: 'https://gitlab.example.com', project: 'acme/widgets' }, feishu: { cli: 'lark' } })
    const github = settings({ github: { repository: 'acme/other', cli: 'gh' }, gitlab: { url: 'https://gitlab.example.com', project: 'acme/widgets' }, feishu: { cli: 'lark' } })
    const gitlab = settings({ github: { repository: 'acme/widgets', cli: 'gh' }, gitlab: { url: 'https://gitlab.example.com', project: 'acme/other' }, feishu: { cli: 'lark' } })
    const feishu = settings({ github: { repository: 'acme/widgets', cli: 'gh' }, gitlab: { url: 'https://gitlab.example.com', project: 'acme/widgets' }, feishu: { cli: 'lark2' } })
    expect([setupChanged(before, github, 'github'), setupChanged(before, gitlab, 'github'), setupChanged(before, feishu, 'github')]).toEqual([true, false, true])
    expect([setupChanged(before, github, 'gitlab'), setupChanged(before, gitlab, 'gitlab'), setupChanged(before, feishu, 'gitlab')]).toEqual([false, true, true])
    expect(setupFields('gitlab')).toEqual({ gitlab: ['url', 'project', 'cli', 'identity', 'workerCli', 'trigger', 'repos', 'servers', 'extraRepos'], feishu: ['cli'],
      meego: ['cli', 'profile'] })
    expect(SETUP_FIELDS).toEqual({ github: ['repository', 'cli'], feishu: ['cli'], meego: ['cli', 'profile'] })
    // Companion repositories are a setup-read field too: changing them restarts dsh-superagent.
    const companions = settings({ github: { repository: 'acme/widgets', cli: 'gh' }, gitlab: { url: 'https://gitlab.example.com', project: 'acme/widgets',
      repos: [{ id: 'web', project: 'acme/web' }] }, feishu: { cli: 'lark' } })
    expect([setupChanged(before, companions, 'gitlab'), setupChanged(before, companions, 'github')]).toEqual([true, false])
    // Additional GitLab servers and their repositories are setup-read too.
    const servers = settings({ github: { repository: 'acme/widgets', cli: 'gh' }, gitlab: { url: 'https://gitlab.example.com', project: 'acme/widgets',
      servers: [{ id: 'legacy', url: 'https://gitlab.legacy.example.com', project: 'legacy/app', cli: 'glab-legacy' }] }, feishu: { cli: 'lark' } })
    expect([setupChanged(before, servers, 'gitlab'), setupChanged(before, servers, 'github')]).toEqual([true, false])
    const extraRepos = settings({ github: { repository: 'acme/widgets', cli: 'gh' }, gitlab: { url: 'https://gitlab.example.com', project: 'acme/widgets',
      servers: [{ id: 'legacy', url: 'https://gitlab.legacy.example.com', project: 'legacy/app', cli: 'glab-legacy' }],
      extraRepos: [{ id: 'legacy-web', connection: 'legacy', project: 'legacy/web' }] }, feishu: { cli: 'lark' } })
    expect([setupChanged(before, extraRepos, 'gitlab'), setupChanged(before, extraRepos, 'github')]).toEqual([true, false])
  })
})

describe('repository catalog', () => {
  const deployment = testMultiRepoDeployment()
  it('names the primary repository main by default, finds companions, and refuses unknown ids listing the catalog', () => {
    const github = testDeployment()
    expect(github.repos).toEqual([testRepo('main', 'acme/widgets')])
    expect(primaryRepo(github)).toEqual(github.repos[0]!)
    expect(repoOf(github)).toBe(github.repos[0])
    expect(repoOf(deployment, 'main')).toMatchObject({ id: 'main', project: 'acme/widgets', projectId: 42 })
    expect(repoOf(deployment, 'web')).toMatchObject({ id: 'web', project: 'acme/web', projectId: 43 })
    expect(() => repoOf(deployment, 'nope')).toThrow('Unknown repository "nope"; this deployment\'s repositories are main, web')
    // Records from before the catalog still resolve their primary repository from the deployment's own fields.
    const legacy = { ...testGitlabDeployment(), repos: undefined } as unknown as Deployment
    expect(repoOf(legacy)).toMatchObject({ id: 'main', forge: 'gitlab', source: 'gitlab', project: 'acme/widgets', projectId: 42, web: 'https://gitlab.example.com' })
  })
  it('chooses the repository a ticket records in execution.repoId, defaulting to main', () => {
    expect(repoForTicket(deployment, { execution: { name: 'a', directory: '/w/a', assignment: '' } })).toMatchObject({ id: 'main' })
    expect(repoForTicket(deployment, { execution: { name: 'a', directory: '/w/a', assignment: '', repoId: 'web' } })).toMatchObject({ id: 'web', project: 'acme/web' })
    expect(() => repoForTicket(deployment, { execution: { name: 'a', directory: '/w/a', assignment: '', repoId: 'ghost' } })).toThrow('Unknown repository "ghost"')
  })
})

describe('setup', () => {
  it('reads the repository from the GitHub Source and the accounts from their CLIs, skipping the worker shims', async () => {
    const deployment = await resolveDeployment(machine(), { repository: 'acme/widgets', cli: 'gh' }, probe, path)
    expect(deployment).toMatchObject({ repository: 'acme/widgets', github: { cli: join(dir, 'bin', 'gh'), login: 'Agent-Bot', noreply: '7+Agent-Bot@users.noreply.github.com' } })
    expect(deployment.github).toEqual({ cli: join(dir, 'bin', 'gh'), login: 'Agent-Bot', noreply: '7+Agent-Bot@users.noreply.github.com' })
    // A GitHub deployment has only the primary repository, named by the canonical repository GitHub reported.
    expect(deployment.repos).toEqual([{ id: 'main', forge: 'github', source: 'github', connection: 'github', project: 'acme/widgets', web: 'https://github.com' }])
    expect(deployment).not.toHaveProperty('feishu')
    // A renamed repository is still resolved by its old name; notifications carry GitHub's current full_name.
    expect((await resolveDeployment(machine(), { repository: 'acme/gadgets', cli: 'gh' }, probe, path)).repository).toBe('acme/widgets')
  })
  it('names what setup needs and where it is set', async () => {
    const needs = (place: string, code: string, values: Record<string, unknown>, github: unknown) =>
      expect(resolveDeployment(machine(), github, probe, path)).rejects.toEqual(setupError(place, code, values))
    const repository = 'acme/widgets'
    await needs('github', 'repositoryUnset', {}, { cli: 'gh' })
    await needs('github', 'agentCliUnset', {}, { repository })
    await needs('github', 'agentCliMissing', { output: `${join(dir, 'missing')} is not an executable file` }, { repository, cli: join(dir, 'missing') })
    await needs('github', 'agentCliMissing', { output: 'bin/gh must be a command name or an absolute path' }, { repository, cli: 'bin/gh' })
    await needs('github', 'agentCliSignedOut', {}, { repository, cli: program(join(dir, 'bin', 'gh-broken'), 'exit 1') })
    await needs('github', 'repositoryReadOnly', { account: 'Agent-Bot', repository: 'acme/widgets' }, { repository, cli: gh(join(dir, 'bin', 'gh-reader'), 'Agent-Bot', false) })
    // Signed in, but the account cannot read the repository, or the CLI names no account.
    const unreadable = program(join(dir, 'bin', 'gh-outsider'),
      `case "$*" in\n  "api user") echo '{"login":"Agent-Bot","id":7}' ;;\n  *) echo 'HTTP 404' >&2; exit 1 ;;\nesac`)
    const output = expect.stringContaining('HTTP 404') as unknown
    await needs('github', 'repositoryUnreadable', { account: 'Agent-Bot', repository: 'acme/widgets', output }, { repository, cli: unreadable })
    await needs('github', 'agentCliNoAccount', {}, { repository, cli: program(join(dir, 'bin', 'gh-anonymous'), `echo '{}'`) })
    expect(() => executable('nothing-here', join(dir, 'bin'))).toThrow('nothing-here is not an executable file on PATH')
  })
  it('reads the Feishu bot from a bot-only lark-cli, or finds none when the Feishu Source names no CLI', async () => {
    expect(await resolveFeishuBot(machine(), {}, probe, path)).toBeUndefined()
    expect(await resolveFeishuBot(machine(), { cli: 'lark-cli' }, probe, path)).toEqual({ cli: join(dir, 'bin', 'lark-cli'), appId: 'cli_bot', brand: 'lark', botId: 'ou_bot', name: 'Widgets Bot' })
    const refuses = async (code: string, values: Record<string, unknown> = {}) => expect(resolveFeishuBot(machine(), { cli: 'lark-cli' }, probe, path)).rejects.toEqual(setupError('feishu', code, values))
    program(join(dir, 'bin', 'lark-cli'), lark({ identities: { bot: { status: 'ready' } } }))
    await refuses('feishuNoApp')
    program(join(dir, 'bin', 'lark-cli'), lark({ appId: 'cli_bot', identities: { bot: { status: 'missing' } } }))
    await refuses('feishuBotNotReady', { app: 'cli_bot', status: 'missing' })
    program(join(dir, 'bin', 'lark-cli'), lark({ appId: 'cli_bot', identities: { bot: { status: 'ready' } } }, 'off'))
    await refuses('feishuUserIdentity', { mode: 'off' })
    program(join(dir, 'bin', 'lark-cli'), lark({ appId: 'cli_bot', identities: { bot: { status: 'ready' } } }, 'bot', { code: 0, data: {} }))
    await refuses('feishuNoBot')
    program(join(dir, 'bin', 'lark-cli'), 'echo "not configured" >&2; exit 1')
    await refuses('feishuCliFailed', { output: expect.stringContaining('not configured') })
  })
  it('reads the Feishu Project account from a signed-in meegle profile, or finds none when the Source names no meegle', async () => {
    expect(await resolveMeego(machine(), {}, probe, path)).toBeUndefined()
    // lark_user_id is wider than a JSON number keeps exactly; its digits are kept as written.
    const meegle = program(join(dir, 'bin', 'meegle'), `case "$*" in
  "--profile bot auth status --format json") echo '{"authenticated":true,"host":"project.example.com"}' ;;
  "--profile bot user me") echo '{"user_key":"1001","name_cn":"Operator"}' ;;
  "--profile bot user search --user-keys 1001") echo '[{"user_key":"1001","lark_user_id":7410598334401232924}]' ;;
  *) echo 'unknown command "user" for "meegle"' >&2; exit 1 ;;
esac`)
    expect(await resolveMeego(machine(), { cli: 'meegle', profile: 'bot' }, probe, path))
      .toEqual({ cli: meegle, profile: 'bot', host: 'project.example.com', userKey: '1001', name: 'Operator', larkUserId: '7410598334401232924' })
    const login = 'meegle --profile other auth login --host <host>'
    await expect(resolveMeego(machine(), { cli: 'meegle', profile: 'other' }, probe, path))
      .rejects.toEqual(setupError('meego', 'meegoSignedOut', { profile: 'other', login, output: expect.stringContaining('unknown command') }))
    await expect(resolveMeego(machine(), { cli: join(dir, 'missing') }, probe, path))
      .rejects.toEqual(setupError('meego', 'meegoCliMissing', { output: `${join(dir, 'missing')} is not an executable file` }))
  })
})
