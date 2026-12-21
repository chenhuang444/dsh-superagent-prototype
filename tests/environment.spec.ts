import { execFile, spawn } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SENSITIVE_ENV_PATTERN, type SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { GIT_LOCATION, PROTECTED_COMMANDS, agentVariables, credentialHelper, runAsWorker, verifyDirectory, withoutDirectory, workerBin, workerGitConfig, workerHooks,
  writeEnvironment }
  from '../src/infra/environment.ts'
import { CliError } from '../src/infra/commands.ts'
import { EXECUTOR_VARIABLES, GROUP_VARIABLES, REPO_VARIABLES, declaredVariables, environmentOf, ticketEnvironment } from '../src/app/execution-environment.ts'
import type { Ticket } from '../src/core/index.ts'
import { SettingsSchema } from '../src/policy.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { gitlabKind } from '../src/sources/gitlab.ts'
import { githubKind } from '../src/sources/github.ts'
import { testDeployment, testGitlab, testGitlabDeployment, testLegacyGitlab, testMixedDeployment, testMultiGitlabDeployment, testMultiRepoDeployment } from './fixtures/deployment.ts'
import { gitlabEnvironment } from '../src/forge/gitlab-environment.ts'
import '../src/forge/gitlab.ts'
import '../src/forge/gerrit.ts'
import { gitEnv } from './fixtures/git.ts'

// Git and shell subprocesses can exceed the 5s default timeout when the test suite runs in parallel.
vi.setConfig({ testTimeout: 30_000 })
const exec = promisify(execFile)
let dir: string
const program = (path: string, body: string): string => { writeFileSync(path, `#!/bin/sh\n${body}\n`); chmodSync(path, 0o755); return path }
/** Worker shell environment after DSH strips credential-shaped variables. */
const workerEnv = (env: Record<string, string | undefined>): Record<string, string> =>
  Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined && !SENSITIVE_ENV_PATTERN.test(entry[0])))
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'environment-')); mkdirSync(join(dir, 'real')) })
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

describe('worker shims', () => {
  it('run a wrapper that calls `gh` by name without reaching the shim again, and keep the caller\'s other PATH entries', async () => {
    program(join(dir, 'real', 'gh'), 'echo "{\\"login\\":\\"agent-bot\\",\\"config\\":\\"$GH_CONFIG_DIR\\",\\"path\\":\\"$PATH\\"}"')
    const wrapper = program(join(dir, 'gh-agent'), `GH_CONFIG_DIR=${dir}/agent-config exec gh "$@"`)
    await writeEnvironment(testDeployment({ stateDir: dir, github: { ...testDeployment().github!, cli: wrapper }, feishu: undefined }), [])
    const bin = workerBin(dir)
    const path = [bin, join(dir, 'venv'), join(dir, 'real'), '/usr/bin', '/bin'].join(':')
    const { stdout } = await exec('gh', ['api', 'user'], { env: { PATH: path }, timeout: 60_000 })
    expect(JSON.parse(stdout)).toEqual({ login: 'agent-bot', config: `${dir}/agent-config`, path: [join(dir, 'venv'), join(dir, 'real'), '/usr/bin', '/bin'].join(':') })
  })
  it('make `lark-cli` fail without a Feishu bot and each blocked command fail with the agent\'s login', async () => {
    await writeEnvironment(testDeployment({ stateDir: dir, feishu: undefined }), ['personal-gh'])
    const bin = workerBin(dir)
    await expect(exec(join(bin, 'lark-cli'), ['im', '+chat-list'])).rejects.toMatchObject({ code: 1, stderr: 'lark-cli is unavailable: this installation has no Feishu bot.\n' })
    await expect(exec(join(bin, 'personal-gh'), [])).rejects.toMatchObject({ code: 1, stderr: 'personal-gh is blocked in this installation; use gh, which acts as agent-bot.\n' })
  })
  it('keep `gh` and `lark-cli` working, and shim no `git`, when the blocked commands name the commands workers need', async () => {
    const gh = program(join(dir, 'gh-agent'), 'echo gh "$@"'), lark = program(join(dir, 'lark-bot'), 'echo lark "$@"')
    const base = testDeployment()
    await writeEnvironment(testDeployment({ stateDir: dir, github: { ...base.github!, cli: gh }, feishu: { ...base.feishu!, cli: lark } }), ['gh', 'git', 'lark-cli'])
    const bin = workerBin(dir)
    expect([(await exec(join(bin, 'gh'), ['api', 'user'])).stdout, (await exec(join(bin, 'lark-cli'), ['im'])).stdout]).toEqual(['gh api user\n', 'lark im\n'])
    expect(readdirSync(bin)).not.toContain('git')
  })
  it('replace only what dsh-superagent wrote and refuse anything else in its places', async () => {
    await writeEnvironment(testDeployment({ stateDir: dir }), ['old-cli'])
    await writeEnvironment(testDeployment({ stateDir: dir }), [])
    expect(readdirSync(workerBin(dir)).sort()).toEqual(['gh', 'lark-cli'])
    // A file that merely contains the marker on a later line, a symlink to a shim, and a foreign gitconfig are all rejected.
    writeFileSync(join(workerBin(dir), 'notes'), `notes\nmore\n${readFileSync(join(workerBin(dir), 'gh'), 'utf8').split('\n')[1]}\n`)
    await expect(writeEnvironment(testDeployment({ stateDir: dir }), [])).rejects.toThrow(`${join(workerBin(dir), 'notes')} was not written by dsh-superagent`)
    rmSync(join(workerBin(dir), 'notes'))
    symlinkSync(join(workerBin(dir), 'gh'), join(workerBin(dir), 'link'))
    await expect(writeEnvironment(testDeployment({ stateDir: dir }), [])).rejects.toThrow('link was not written by dsh-superagent')
    rmSync(join(workerBin(dir), 'link'))
    writeFileSync(workerGitConfig(dir), '[user]\n\tname = someone\n')
    await expect(writeEnvironment(testDeployment({ stateDir: dir }), [])).rejects.toThrow(`${workerGitConfig(dir)} was not written by dsh-superagent`)
    expect(readFileSync(workerGitConfig(dir), 'utf8')).toBe('[user]\n\tname = someone\n')
  })
  it('replaces the files it wrote under the project\'s earlier names', async () => {
    await writeEnvironment(testDeployment({ stateDir: dir }), ['old-cli', 'older-cli'])
    const legacy = (file: string, name: string) => writeFileSync(file, readFileSync(file, 'utf8').replace('Written by dsh-superagent', `Written by ${name}`))
    legacy(join(workerBin(dir), 'old-cli'), 'dsh-tag'); legacy(join(workerBin(dir), 'older-cli'), 'dsh-freelancer'); legacy(workerGitConfig(dir), 'dsh-go')
    await writeEnvironment(testDeployment({ stateDir: dir }), [])
    expect(readdirSync(workerBin(dir)).sort()).toEqual(['gh', 'lark-cli'])
    expect(readFileSync(workerGitConfig(dir), 'utf8')).toContain('Written by dsh-superagent')
  })
})

describe('the worker\'s meegle', () => {
  const meego = { profile: 'super agent', host: 'project.example.com', userKey: '1001', name: 'Alice', larkUserId: 'ou_alice' }
  let bin: string
  /** Runs the worker's meegle; the fake meegle prints the arguments it got, one per line. */
  const meegle = async (...args: string[]): Promise<string> => (await exec(join(bin, 'meegle'), args)).stdout
  const refused = (args: string[], message: string) => expect(meegle(...args)).rejects.toMatchObject({ code: 1, stdout: '', stderr: expect.stringContaining(message) })
  beforeEach(async () => {
    const cli = program(join(dir, 'real', 'meegle'), 'for arg do echo "$arg"; done')
    await writeEnvironment(testDeployment({ stateDir: dir, feishu: undefined, meego: { ...meego, cli } }), ['meegle'])
    bin = workerBin(dir)
  })
  it('runs read commands under the Source\'s profile, with global flags before, between and after the command words', async () => {
    expect(await meegle('comment', 'list', '--project-key', 'p1', '--work-item-id', '7')).toBe('--profile\nsuper agent\ncomment\nlist\n--project-key\np1\n--work-item-id\n7\n')
    for (const args of [['workitem', 'get', '--work-item-id', '7'], ['-o', 'table', 'view', 'get'], ['--format=json', 'workitem', '--select', 'id', '+batch-get'],
      ['-ojson', 'attachment', '+download'], ['--set', 'a=b', '-P', '{"x":1}', 'workflow', 'get-node'], ['--params={}', '-v', 'user', 'me'],
      ['team', 'list-members'], ['url', 'decode', '--url', 'https://project.example.com/acme/story/detail/7'], ['project', 'search'],
      ['inspect', 'comment.add'], ['help', 'comment', 'add'], ['version'], ['--version'], [], ['comment'], ['--help']]) {
      expect((await meegle(...args)).split('\n').slice(0, 2), args.join(' ')).toEqual(['--profile', 'super agent'])
    }
  })
  it('prints only help for other commands, and not when -h is a flag\'s value', async () => {
    expect(await meegle('comment', 'add', '--help', '--help=false', '--content', 'hi')).toBe('--profile\nsuper agent\ncomment\nadd\n--help\n')
    expect(await meegle('-h', 'workitem', 'create')).toBe('--profile\nsuper agent\nworkitem\ncreate\n--help\n')
    await refused(['comment', 'add', '--content', '-h'], 'comment add is refused')
    await refused(['--select', '-h', 'workitem', 'create'], 'workitem create is refused')
  })
  it('refuses writes, unknown commands and flags it cannot tell apart, saying that writes go through the host', async () => {
    const write = 'is refused: it may write to Feishu Project, which workers only read. Ask the host to do it; there is no tool for writes yet.'
    for (const args of [['comment', 'add', '--content', 'hi'], ['workitem', 'update'], ['workflow', 'transition'], ['-o', 'json', 'view', 'create-fixed'],
      ['attachment', '+upload'], ['subtask', 'create'], ['config', 'profile', 'use', 'default'], ['auth', 'logout'], ['telemetry']]) {
      await refused(args, `${args.filter(arg => !arg.startsWith('-') && arg !== 'json').slice(0, 2).join(' ')} ${write}`)
    }
    // A command flag before the command words takes a value too, as `--content list` does here.
    await refused(['comment', '--content', 'list', 'add'], 'only global flags (-o, --select, --set, -P) may come before the command')
    await refused(['--dry-run=x', 'comment', 'add'], 'comment add is refused')
  })
  it('refuses another profile in any form', async () => {
    for (const args of [['--profile', 'default', 'user', 'me'], ['user', 'me', '--profile=default'], ['comment', 'add', '--profile', 'x']]) {
      await refused(args, '--profile is refused: dsh-superagent passes the profile of its own account.')
    }
  })
  it('is not written without the Meego Source, where blocking meegle works again', async () => {
    await writeEnvironment(testDeployment({ stateDir: dir, feishu: undefined }), [])
    expect(readdirSync(bin)).not.toContain('meegle')
    await writeEnvironment(testDeployment({ stateDir: dir, feishu: undefined }), ['meegle'])
    await expect(exec(join(bin, 'meegle'), ['user', 'me'])).rejects.toMatchObject({ code: 1, stderr: 'meegle is blocked in this installation; use gh, which acts as agent-bot.\n' })
  })
})

describe('agent git configuration', () => {
  it('ignores the operator\'s global and system git configuration, also after DSH drops credential-shaped variables', async () => {
    const home = join(dir, 'home'); mkdirSync(home)
    // Operator configuration that rewrites HTTPS to SSH, enables commit signing, and sets a credential helper.
    writeFileSync(join(home, '.gitconfig'), '[url "git@github.com:"]\n\tinsteadOf = https://github.com/\n[commit]\n\tgpgsign = true\n[credential]\n\thelper = osxkeychain\n')
    const deployment = testDeployment({ stateDir: dir, github: { ...testDeployment().github!, cli: '/opt/agent tools/gh' } })
    await writeEnvironment(deployment, [])
    // Operator identity variables and git's fallback from the OS username must not apply to worker commits.
    const env = workerEnv({ PATH: process.env.PATH, HOME: home, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.abbrev', GIT_CONFIG_VALUE_0: '12', GIT_AUTHOR_NAME: 'Operator', GIT_COMMITTER_EMAIL: 'operator@example.com', ...agentVariables(dir) })
    const git = async (...args: string[]): Promise<string> => (await exec('git', args, { cwd: dir, env })).stdout.trim()
    await git('init', '-q', 'repo')
    await exec('git', ['-C', 'repo', 'remote', 'add', 'origin', 'git@github.com:acme/widgets.git'], { cwd: dir, env })
    expect(await git('-C', 'repo', 'remote', 'get-url', '--push', 'origin')).toBe('https://github.com/acme/widgets.git')
    expect(await git('config', '--show-origin', '--get-all', 'credential.https://github.com.helper')).toBe(`file:${workerGitConfig(dir)}\t${credentialHelper('/opt/agent tools/gh')}`)
    expect(await git('config', '--get-all', 'credential.helper')).toBe('')
    await expect(git('config', 'commit.gpgsign')).rejects.toThrow()
    await expect(git('config', 'core.abbrev')).rejects.toThrow()
    expect(env).not.toHaveProperty('GIT_AUTHOR_NAME')
    expect(env).not.toHaveProperty('GIT_COMMITTER_EMAIL')
    await expect(git('-C', 'repo', 'commit', '--allow-empty', '-q', '-m', 'without identity')).rejects.toMatchObject({ stderr: expect.stringContaining('no email was given') })
    await git('-C', 'repo', '-c', 'user.name=Alice', '-c', 'user.email=alice@example.com', 'commit', '--allow-empty', '-q', '-m', 'with identity')
    expect(await git('-C', 'repo', 'log', '-1', '--format=%an <%ae> / %cn <%ce>')).toBe('Alice <alice@example.com> / Alice <alice@example.com>')
  })
})

describe('GitLab worker environment', () => {
  const gitlab = (cli: string) => testGitlabDeployment({ stateDir: dir, gitlab: testGitlab({ cli, url: 'https://gitlab.example.com:8443', host: 'gitlab.example.com:8443' }), feishu: undefined })
  it('runs the agent\'s glab on the configured host, refuses gh, and names glab in the blocked commands\' hint', async () => {
    program(join(dir, 'real', 'glab'), 'echo "{\\"host\\":\\"$GITLAB_HOST\\",\\"config\\":\\"$GLAB_CONFIG_DIR\\",\\"args\\":\\"$*\\"}"')
    const wrapper = program(join(dir, 'glab-agent'), `GLAB_CONFIG_DIR=${dir}/agent-config exec glab "$@"`)
    await writeEnvironment(gitlab(wrapper), ['personal-glab'], gitlabEnvironment)
    const bin = workerBin(dir)
    expect(readdirSync(bin).sort()).toEqual(['gh', 'glab', 'lark-cli', 'personal-glab'])
    const path = [bin, join(dir, 'real'), '/usr/bin', '/bin'].join(':')
    const { stdout } = await exec('glab', ['api', 'user'], { env: { PATH: path }, timeout: 60_000 })
    expect(JSON.parse(stdout)).toEqual({ host: 'gitlab.example.com:8443', config: `${dir}/agent-config`, args: 'api user' })
    await expect(exec(join(bin, 'gh'), ['api', 'user'])).rejects.toMatchObject({ code: 1,
      stderr: 'gh is unavailable: this installation\'s code host is GitLab; use glab, which acts as agent-bot.\n' })
    await expect(exec(join(bin, 'personal-glab'), [])).rejects.toMatchObject({ code: 1, stderr: 'personal-glab is blocked in this installation; use glab, which acts as agent-bot.\n' })
    // Blocking the commands workers need leaves glab working.
    await writeEnvironment(gitlab(wrapper), ['glab', 'git', 'lark-cli'], gitlabEnvironment)
    expect((await exec('glab', ['version'], { env: { PATH: path } })).stdout).toContain('"args":"version"')
    expect(PROTECTED_COMMANDS).toEqual(['gh', 'git', 'lark-cli', 'glab'])
  })
  it('lets git push to the server over HTTPS with glab\'s credentials and reads them only from the agent\'s configuration', async () => {
    const home = join(dir, 'home'); mkdirSync(home)
    writeFileSync(join(home, '.gitconfig'), '[credential]\n\thelper = osxkeychain\n')
    await writeEnvironment(gitlab('/opt/agent tools/glab'), [], gitlabEnvironment)
    const env = workerEnv({ PATH: process.env.PATH, HOME: home, GITLAB_HOST: 'other.example.com', ...agentVariables(dir) })
    for (const name of ['GITLAB_TOKEN', 'GITLAB_ACCESS_TOKEN', 'OAUTH_TOKEN', 'CI_JOB_TOKEN', 'GITLAB_HOST']) expect(agentVariables(dir)).toHaveProperty(name, undefined)
    expect(env).not.toHaveProperty('GITLAB_HOST')
    const git = async (...args: string[]): Promise<string> => (await exec('git', args, { cwd: dir, env })).stdout.trim()
    await git('init', '-q', 'repo')
    // The SSH forms name the host without its port; the HTTPS address keeps it.
    for (const remote of ['git@gitlab.example.com:acme/widgets.git', 'ssh://git@gitlab.example.com/acme/widgets.git']) {
      await git('-C', 'repo', 'remote', 'add', 'origin', remote)
      expect(await git('-C', 'repo', 'remote', 'get-url', '--push', 'origin')).toBe('https://gitlab.example.com:8443/acme/widgets.git')
      await git('-C', 'repo', 'remote', 'remove', 'origin')
    }
    expect(await git('config', '--show-origin', '--get-all', 'credential.https://gitlab.example.com:8443.helper'))
      .toBe(`file:${workerGitConfig(dir)}\t${credentialHelper('/opt/agent tools/glab')}`)
    expect(await git('config', '--get-all', 'credential.helper')).toBe('')
    expect(readFileSync(workerGitConfig(dir), 'utf8')).not.toContain('github.com')
  })
  it('passes the check when git reads the credential lines, and names the address when it does not', async () => {
    await writeEnvironment(gitlab('/opt/agent tools/glab'), [], gitlabEnvironment)
    const signal = new AbortController().signal
    await expect(gitlabEnvironment.verify(gitlab('/opt/agent tools/glab'), subprocess(workerGitConfig(dir)), signal)).resolves.toBeUndefined()
    writeFileSync(join(dir, 'empty'), '')
    await expect(gitlabEnvironment.verify(gitlab('/opt/agent tools/glab'), subprocess(join(dir, 'empty')), signal))
      .rejects.toMatchObject({ code: 'gitlabGitTooOld', place: 'deployment', values: { url: 'https://gitlab.example.com:8443' } })
  })
  it('runs each server\'s glab for its own repositories and commands, with credentials and URL rewrites for both hosts', async () => {
    program(join(dir, 'real', 'glab'), 'echo "{\\"host\\":\\"$GITLAB_HOST\\",\\"config\\":\\"$GLAB_CONFIG_DIR\\",\\"args\\":\\"$*\\"}"')
    const primaryCli = program(join(dir, 'glab-primary'), `GLAB_CONFIG_DIR=${dir}/primary-config exec glab "$@"`)
    const legacyCli = program(join(dir, 'glab-legacy'), `GLAB_CONFIG_DIR=${dir}/legacy-config exec glab "$@"`)
    const multi = testMultiGitlabDeployment({ stateDir: dir, feishu: undefined,
      gitlab: testGitlab({ cli: primaryCli, url: 'https://gitlab.example.com', host: 'gitlab.example.com' }),
      legacy: testLegacyGitlab({ cli: legacyCli, url: 'https://gitlab.legacy.example.com', host: 'gitlab.legacy.example.com' }) })
    await writeEnvironment(multi, [], gitlabEnvironment)
    const path = [workerBin(dir), join(dir, 'real'), '/usr/bin', '/bin'].join(':')
    const run = async (cwd: string, args: string[]) => JSON.parse((await exec('glab', args, { cwd, env: { PATH: path }, timeout: 60_000 })).stdout)
    // A checkout of the legacy server's repository selects the legacy glab; one of the primary server selects the primary glab.
    for (const folder of ['primary-repo', 'legacy-repo']) {
      mkdirSync(join(dir, folder))
      const remote = folder === 'primary-repo' ? 'https://gitlab.example.com/acme/widgets.git' : 'git@gitlab.legacy.example.com:legacy/app.git'
      await exec('git', ['init', '-q'], { cwd: join(dir, folder) })
      await exec('git', ['remote', 'add', 'origin', remote], { cwd: join(dir, folder) })
    }
    expect(await run(join(dir, 'legacy-repo'), ['api', 'user'])).toEqual({ host: 'gitlab.legacy.example.com', config: `${dir}/legacy-config`, args: 'api user' })
    expect(await run(join(dir, 'primary-repo'), ['api', 'user'])).toEqual({ host: 'gitlab.example.com', config: `${dir}/primary-config`, args: 'api user' })
    // Outside a clone, a host or repository URL in the arguments selects the server; otherwise the primary is the default.
    expect(await run(dir, ['api', '--hostname', 'gitlab.legacy.example.com', 'user'])).toEqual({ host: 'gitlab.legacy.example.com', config: `${dir}/legacy-config`, args: 'api --hostname gitlab.legacy.example.com user' })
    expect(await run(dir, ['mr', 'merge', '9', '--repo', 'https://gitlab.legacy.example.com/legacy/app'])).toMatchObject({ host: 'gitlab.legacy.example.com', config: `${dir}/legacy-config` })
    expect(await run(dir, ['api', 'user'])).toEqual({ host: 'gitlab.example.com', config: `${dir}/primary-config`, args: 'api user' })
    // `gh` still fails once, naming no single account because the deployment has two servers; the credential file serves both hosts with their own glab.
    await expect(exec(join(workerBin(dir), 'gh'), [])).rejects.toMatchObject({ stderr: 'gh is unavailable: this installation\'s code host is GitLab; use glab, which acts as the account of this ticket\'s GitLab server; post notes, open and update merge requests and resolve discussions through the gitlab_* tools.\n' })
    const gitEnvDir = workerEnv({ PATH: process.env.PATH, HOME: dir, ...agentVariables(dir) })
    const git = async (...args: string[]) => (await exec('git', args, { cwd: dir, env: gitEnvDir })).stdout.trim()
    expect(await git('config', '--get-all', 'credential.https://gitlab.example.com.helper')).toBe(credentialHelper(primaryCli))
    expect(await git('config', '--get-all', 'credential.https://gitlab.legacy.example.com.helper')).toBe(credentialHelper(legacyCli))
    expect(readFileSync(workerGitConfig(dir), 'utf8')).toContain('insteadOf = git@gitlab.legacy.example.com:')
    expect(readFileSync(workerGitConfig(dir), 'utf8')).toContain('insteadOf = ssh://git@gitlab.legacy.example.com/')
    const signal = new AbortController().signal
    await expect(gitlabEnvironment.verify(multi, subprocess(workerGitConfig(dir)), signal)).resolves.toBeUndefined()
  })
})

describe('GitLab personal mode worker environment', () => {
  const personal = (cli: string, workerCli: string) => testGitlabDeployment({ stateDir: dir, feishu: undefined,
    gitlab: testGitlab({ cli, workerCli, identity: 'personal', url: 'https://gitlab.example.com:8443', host: 'gitlab.example.com:8443' }) })
  it('gives workers the worker\'s glab, for commands and for git\'s credentials, and says writes go through the tools', async () => {
    program(join(dir, 'real', 'glab'), 'echo "$GLAB_CONFIG_DIR"')
    const host = program(join(dir, 'glab-agent'), `GLAB_CONFIG_DIR=${dir}/agent-config exec glab "$@"`)
    const worker = program(join(dir, 'glab-worker'), `GLAB_CONFIG_DIR=${dir}/worker-config exec glab "$@"`)
    await writeEnvironment(personal(host, worker), ['personal-glab'], gitlabEnvironment)
    const path = [workerBin(dir), join(dir, 'real'), '/usr/bin', '/bin'].join(':')
    expect((await exec('glab', ['api', 'user'], { env: { PATH: path } })).stdout).toBe(`${dir}/worker-config\n`)
    const hint = 'use glab, which acts as agent-bot with read-only API access; post notes, open and update merge requests and resolve discussions through the gitlab_* tools'
    await expect(exec(join(workerBin(dir), 'personal-glab'), [])).rejects.toMatchObject({ stderr: `personal-glab is blocked in this installation; ${hint}.\n` })
    await expect(exec(join(workerBin(dir), 'gh'), [])).rejects.toMatchObject({ stderr: `gh is unavailable: this installation's code host is GitLab; ${hint}.\n` })
    const config = readFileSync(workerGitConfig(dir), 'utf8')
    expect(config).toContain(`helper = ${JSON.stringify(credentialHelper(worker))}`)
    expect(config).not.toContain(host)
    expect(config).toContain(`[core]\n\thooksPath = "${workerHooks(dir)}"`)
    const signal = new AbortController().signal
    await expect(gitlabEnvironment.verify(personal(host, worker), subprocess(workerGitConfig(dir)), signal)).resolves.toBeUndefined()
    await expect(gitlabEnvironment.verify(testGitlabDeployment({ stateDir: dir, gitlab: testGitlab({ cli: host, url: 'https://gitlab.example.com:8443' }) }),
      subprocess(workerGitConfig(dir)), signal)).rejects.toMatchObject({ code: 'gitlabGitTooOld' })
    // Back to a dedicated account: no hooks, and the directory holds none of them.
    await writeEnvironment(testGitlabDeployment({ stateDir: dir, feishu: undefined, gitlab: testGitlab({ cli: host }) }), [], gitlabEnvironment)
    expect(readFileSync(workerGitConfig(dir), 'utf8')).not.toContain('hooksPath')
    expect(readdirSync(workerHooks(dir))).toEqual([])
  })
  describe('pre-push guard', () => {
    let env: Record<string, string>
    const git = async (cwd: string, ...args: string[]) => (await exec('git', args, { cwd: join(dir, cwd), env })).stdout.trim()
    const push = (...args: string[]) => git('work', 'push', 'origin', ...args)
    beforeEach(async () => {
      await writeEnvironment(personal('/bin/false', '/bin/false'), [], gitlabEnvironment)
      env = workerEnv({ PATH: process.env.PATH, HOME: dir, ...agentVariables(dir), GIT_AUTHOR_NAME: 'A', GIT_AUTHOR_EMAIL: 'a@example.com',
        GIT_COMMITTER_NAME: 'A', GIT_COMMITTER_EMAIL: 'a@example.com' })
      await exec('git', ['init', '-q', '--bare', '-b', 'main', 'remote.git'], { cwd: dir, env })
      await exec('git', ['init', '-q', '-b', 'main', 'work'], { cwd: dir, env })
      await git('work', 'remote', 'add', 'origin', join(dir, 'remote.git'))
      await git('work', 'commit', '-q', '--allow-empty', '-m', 'first')
      // The remote's default branch as a person pushed it, past the guard.
      await exec('git', ['-C', join(dir, 'work'), '-c', 'core.hooksPath=/dev/null', 'push', '-q', 'origin', 'main'], { env })
      await git('work', 'remote', 'set-head', 'origin', 'main')
    })
    it('lets the ticket\'s branch through and runs the repository\'s own pre-push hook with the same input', async () => {
      const log = join(dir, 'hook.log')
      program(join(dir, 'work', '.git', 'hooks', 'pre-push'), `echo "$1" >> ${log}; cat >> ${log}`)
      await git('work', 'switch', '-q', '-c', 'agent/fix-button')
      await git('work', 'commit', '-q', '--allow-empty', '-m', 'fix')
      await push('agent/fix-button')
      expect(await git('remote.git', 'branch', '--list', 'agent/fix-button')).toContain('agent/fix-button')
      expect(readFileSync(log, 'utf8')).toMatch(/^origin\nrefs\/heads\/agent\/fix-button [0-9a-f]{40} refs\/heads\/agent\/fix-button 0{40}\n$/)
    })
    it('refuses tags, deletions and the default branch, naming why', async () => {
      const refused = (args: string[], why: string) => expect(push(...args)).rejects.toMatchObject({ stderr: expect.stringContaining(`dsh-superagent: push refused: ${why}`) })
      await git('work', 'tag', 'v1')
      await refused(['v1'], 'refs/tags/v1 is a tag')
      // git runs no pre-push hook when nothing would change, so the branch has something new.
      await git('work', 'commit', '-q', '--allow-empty', '-m', 'second')
      await refused(['HEAD:refs/heads/main'], 'main is the default branch of origin')
      await exec('git', ['-C', join(dir, 'work'), '-c', 'core.hooksPath=/dev/null', 'push', '-q', 'origin', 'HEAD:refs/heads/old'], { env })
      await refused([':old'], 'it deletes refs/heads/old')
      // Without the remote's HEAD, main and master are refused.
      await git('work', 'remote', 'set-head', 'origin', '-d')
      await refused(['HEAD:master'], 'master is a default branch')
      expect(await git('remote.git', 'tag', '--list')).toBe('')
    })
  })
})

it('fails instead of asking the operator\'s askpass helpers when the agent\'s credential helper has no answer', async () => {
  const log = join(dir, 'asked')
  const askpass = program(join(dir, 'askpass'), `echo asked >> ${log}; echo operator-secret`)
  const agent = program(join(dir, 'real', 'gh'), 'exit 0')
  const deployment = testDeployment({ stateDir: dir, github: { ...testDeployment().github!, cli: agent } })
  await writeEnvironment(deployment, [])
  const env = workerEnv({ PATH: process.env.PATH, HOME: dir, GIT_ASKPASS: askpass, SSH_ASKPASS: askpass, ...agentVariables(dir) })
  await exec('git', ['init', '-q', 'repo'], { cwd: dir, env })
  await exec('git', ['-C', 'repo', 'config', 'core.askPass', askpass], { cwd: dir, env })
  const fill = exec('git', ['-C', 'repo', 'credential', 'fill'], { cwd: dir, env, timeout: 60_000 })
  fill.child.stdin?.end('protocol=https\nhost=github.com\n\n')
  await expect(fill).rejects.toMatchObject({ stderr: expect.stringContaining('terminal prompts disabled') })
  expect(() => readFileSync(log, 'utf8')).toThrow()
})

it('removes every spelling of a directory from PATH and keeps the other entries', () => {
  mkdirSync(join(dir, 'state', 'worker-bin'), { recursive: true })
  symlinkSync(join(dir, 'state'), join(dir, 'link'))
  const bin = join(dir, 'state', 'worker-bin')
  expect(withoutDirectory([`${bin}/`, join(dir, 'link', 'worker-bin'), '/usr/bin', 'node_modules/.bin'].join(':'), bin)).toBe('/usr/bin:node_modules/.bin')
})

/** Minimal SubprocessRuntime backed by child_process.spawn with an isolated global git config. */
const subprocess = (config: string): SubprocessRuntime => ({
  spawn: ({ argv, cwd }: { argv: readonly string[]; cwd: string }) => {
    const child = spawn(argv[0]!, argv.slice(1), { cwd, env: gitEnv({ GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: '1' }) })
    const output = { stdout: '', stderr: '' }
    child.stdout.on('data', chunk => { output.stdout += String(chunk) })
    child.stderr.on('data', chunk => { output.stderr += String(chunk) })
    const reader = (name: 'stdout' | 'stderr') => ({ readFrom: () => ({ text: output[name], nextOffset: 0, lossy: false }) })
    const done = new Promise(resolve => child.on('close', code => resolve({ exitCode: code, signal: null })))
    return { done, collected: { stdout: reader('stdout'), stderr: reader('stderr') } }
  },
}) as unknown as SubprocessRuntime
describe('ticket directory check', () => {
  const signal = new AbortController().signal
  const env = () => gitEnv({ GIT_CONFIG_GLOBAL: join(dir, 'global'), GIT_CONFIG_NOSYSTEM: '1' })
  const git = (...args: string[]) => exec('git', args, { cwd: dir, env: env() })
  const check = (directory: string) => verifyDirectory(join(dir, directory), subprocess(join(dir, 'global')), signal)
  beforeEach(() => { writeFileSync(join(dir, 'global'), '[credential]\n\thelper = global-helper\n') })
  it('passes a directory whose repository adds no credentials, and one outside any repository', async () => {
    await git('init', '-q', 'repo')
    await expect(check('repo')).resolves.toBeUndefined()
    // When no config key matches at all, git config --get-regexp exits with status 1.
    writeFileSync(join(dir, 'global'), '')
    await expect(check('real')).resolves.toBeUndefined()
  })
  it('names the credential settings of the repository\'s own configuration', async () => {
    await git('init', '-q', 'repo')
    await git('-C', 'repo', 'config', 'http.https://github.com/.extraheader', 'AUTHORIZATION: basic x')
    await expect(check('repo')).rejects.toThrow('sets http.https://github.com/.extraheader')
  })
  it('fails when git cannot read the repository\'s configuration, instead of passing it', async () => {
    await git('init', '-q', 'repo')
    writeFileSync(join(dir, 'repo', '.git', 'config'), '[core\n')
    await expect(check('repo')).rejects.toThrow(/bad config/)
  })
  it('reports a failed command\'s exit status', async () => {
    const failing = ['sh', '-c', 'echo nope >&2; exit 3']
    const error = await runAsWorker(subprocess(join(dir, 'global')), failing, dir, signal).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(CliError)
    expect(error).toMatchObject({ message: 'nope', exitCode: 3 })
  })
})

describe('the repository the host\'s environment names', () => {
  it('is left alone by the tests\' git and named in no worker\'s environment, as when they run inside `git rebase --exec`', async () => {
    // A scratch repository stands for the one under test, which `git rebase --exec` names in GIT_DIR and GIT_WORK_TREE.
    await exec('git', ['init', '-q', 'scratch'], { cwd: dir, env: gitEnv() })
    const config = () => readFileSync(join(dir, 'scratch', '.git', 'config'), 'utf8')
    const before = config()
    vi.stubEnv('GIT_DIR', join(dir, 'scratch', '.git')); vi.stubEnv('GIT_WORK_TREE', join(dir, 'scratch'))
    // The operator's limit on git's search for a repository names none, and stays.
    vi.stubEnv('GIT_CEILING_DIRECTORIES', dir)
    try {
      // What the tests do: a repository of their own, checked as a ticket directory.
      await exec('git', ['init', '-q', 'repo'], { cwd: dir, env: gitEnv({ GIT_CONFIG_GLOBAL: join(dir, 'global'), GIT_CONFIG_NOSYSTEM: '1' }) })
      writeFileSync(join(dir, 'global'), '')
      await expect(verifyDirectory(join(dir, 'repo'), subprocess(join(dir, 'global')), new AbortController().signal)).resolves.toBeUndefined()
      expect(readdirSync(join(dir, 'repo'))).toContain('.git')
      expect(config()).toBe(before)
      // The worker environment, which workers' shells and the host's own commands get, names no repository.
      const env = workerEnv({ ...process.env, ...agentVariables(dir) })
      for (const name of GIT_LOCATION) expect(env, name).not.toHaveProperty(name)
      expect(env.GIT_CEILING_DIRECTORIES).toBe(dir)
    } finally { vi.unstubAllEnvs() }
  })
})

describe('execution environment variables', () => {
  const settingsOf = (repos: unknown[] = []) =>
    SettingsSchema.parse({ sources: { gitlab: { enabled: true, config: { url: 'https://gitlab.example.com', project: 'acme/widgets', repos } } } })
  const registryOf = (settings: ReturnType<typeof SettingsSchema.parse>) => {
    const sources = new SourceRegistry(() => settings)
    sources.register(gitlabKind)
    return sources
  }
  const ticketOf = (fields: Partial<Ticket> = {}): Ticket => ({ id: 'tk_1', title: 'Fix', decisionId: 'd1',
    mandate: { strength: 'explicit', policyVersion: '', basis: { via: 'listed' }, actor: { source: 'gitlab', id: 'alice' }, scope: '' },
    channels: [], assignments: [], inputs: [], undelivered: [], createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    origin: { triggerId: 'tr_1', triggerIds: [] }, ...fields })
  const valuesOf = (variables: { key: string; value: string }[]) => Object.fromEntries(variables.map(variable => [variable.key, variable.value]))

  it('keeps a single primary-repository ticket\'s variables exactly as before', () => {
    const settings = settingsOf()
    const sources = registryOf(settings)
    const variables = ticketEnvironment({ deployment: testGitlabDeployment(), sources, settings,
      ticket: ticketOf({ execution: { name: 'fix', directory: '/w/fix', assignment: '' } }) })
    // The executor's four variables, then the Source's; no repository or group variables appear.
    expect(variables.map(variable => variable.key)).toEqual([...EXECUTOR_VARIABLES.map(variable => variable.key),
      ...gitlabKind.environment!.variables.map(variable => variable.key)])
    expect(valuesOf(variables)).toMatchObject({ DSH_SUPERAGENT_DIR: '/w/fix', DSH_SUPERAGENT_NAME: 'fix', DSH_SUPERAGENT_TICKET: 'tk_1',
      DSH_SUPERAGENT_BLOCKED_COMMANDS: '', DSH_SUPERAGENT_GITLAB_PROJECT: 'acme/widgets', DSH_SUPERAGENT_GITLAB_PROJECT_ID: '42' })
    // The deployment-wide environment (no ticket) and a GitHub deployment stay unchanged too.
    expect(environmentOf({ deployment: testGitlabDeployment(), sources, settings }).map(variable => variable.key))
      .toEqual([...EXECUTOR_VARIABLES.filter(variable => !variable.ticket).map(variable => variable.key),
        ...gitlabKind.environment!.variables.map(variable => variable.key)])
    expect(declaredVariables(sources, settings)[0]!.variables.map(variable => variable.key)).toEqual(EXECUTOR_VARIABLES.map(variable => variable.key))
  })

  it('adds repository variables for a companion or group ticket, and group variables only for a group ticket', () => {
    const deployment = testMultiRepoDeployment()
    const settings = settingsOf([{ id: 'web', project: 'acme/web' }])
    const sources = registryOf(settings)
    // A single ticket of a companion repository (no group): repository variables only, and the Source names its project.
    const single = ticketEnvironment({ deployment, sources, settings,
      ticket: ticketOf({ execution: { name: 'fix-web', directory: '/w/fix-web', assignment: '', repoId: 'web', role: 'change' } }) })
    expect(single.map(variable => variable.key)).toEqual(['DSH_SUPERAGENT_DIR', 'DSH_SUPERAGENT_NAME', 'DSH_SUPERAGENT_TICKET', 'DSH_SUPERAGENT_BLOCKED_COMMANDS',
      'DSH_SUPERAGENT_REPO_ID', 'DSH_SUPERAGENT_REPO_ROLE', 'DSH_SUPERAGENT_REPO_PROJECT', ...gitlabKind.environment!.variables.map(variable => variable.key)])
    expect(valuesOf(single)).toMatchObject({ DSH_SUPERAGENT_REPO_ID: 'web', DSH_SUPERAGENT_REPO_ROLE: 'change', DSH_SUPERAGENT_REPO_PROJECT: 'acme/web',
      DSH_SUPERAGENT_GITLAB_PROJECT: 'acme/web', DSH_SUPERAGENT_GITLAB_PROJECT_ID: '43' })
    // A group's primary ticket (main, change) gets the repository variables too, and the group's id, name and directory.
    const group = { id: 'g1', name: 'fix-abc', directory: '/state/groups/fix-abc' }
    const primary = ticketEnvironment({ deployment, sources, settings, group,
      ticket: ticketOf({ groupId: 'g1', execution: { name: 'fix-abc', directory: '/w/fix-abc', assignment: '', repoId: 'main', role: 'change' } }) })
    expect(primary.map(variable => variable.key).slice(4, 10)).toEqual(['DSH_SUPERAGENT_REPO_ID', 'DSH_SUPERAGENT_REPO_ROLE', 'DSH_SUPERAGENT_REPO_PROJECT',
      'DSH_SUPERAGENT_GROUP_ID', 'DSH_SUPERAGENT_GROUP_NAME', 'DSH_SUPERAGENT_GROUP_DIR'])
    expect(valuesOf(primary)).toMatchObject({ DSH_SUPERAGENT_REPO_ID: 'main', DSH_SUPERAGENT_REPO_ROLE: 'change', DSH_SUPERAGENT_REPO_PROJECT: 'acme/widgets',
      DSH_SUPERAGENT_GROUP_ID: 'g1', DSH_SUPERAGENT_GROUP_NAME: 'fix-abc', DSH_SUPERAGENT_GROUP_DIR: '/state/groups/fix-abc',
      DSH_SUPERAGENT_GITLAB_PROJECT: 'acme/widgets', DSH_SUPERAGENT_GITLAB_PROJECT_ID: '42' })
    // A group's context ticket in the companion repository is read-only there and names its own project.
    const context = ticketEnvironment({ deployment, sources, settings, group,
      ticket: ticketOf({ groupId: 'g1', execution: { name: 'ctx-web', directory: '/w/ctx-web', assignment: '', repoId: 'web', role: 'context' } }) })
    expect(valuesOf(context)).toMatchObject({ DSH_SUPERAGENT_REPO_ID: 'web', DSH_SUPERAGENT_REPO_ROLE: 'context', DSH_SUPERAGENT_REPO_PROJECT: 'acme/web',
      DSH_SUPERAGENT_GROUP_NAME: 'fix-abc', DSH_SUPERAGENT_GITLAB_PROJECT: 'acme/web', DSH_SUPERAGENT_GITLAB_PROJECT_ID: '43' })
  })

  it('fills group name and directory only from the group passed for a group ticket, and gives a non-group ticket no group variables', () => {
    const deployment = testMultiRepoDeployment()
    const settings = settingsOf([{ id: 'web', project: 'acme/web' }])
    const sources = registryOf(settings)
    // Without the group record, the id is known and the name and directory stay empty rather than guessing.
    const orphan = ticketEnvironment({ deployment, sources, settings,
      ticket: ticketOf({ groupId: 'g1', execution: { name: 'x', directory: '/w/x', assignment: '' } }) })
    expect(valuesOf(orphan)).toMatchObject({ DSH_SUPERAGENT_GROUP_ID: 'g1', DSH_SUPERAGENT_GROUP_NAME: '', DSH_SUPERAGENT_GROUP_DIR: '',
      DSH_SUPERAGENT_REPO_ID: 'main', DSH_SUPERAGENT_REPO_PROJECT: 'acme/widgets' })
    // A ticket outside any group ignores a group argument: no group or repository variables at all.
    const stray = ticketEnvironment({ deployment, sources, settings, group: { id: 'g1', name: 'n', directory: '/d' },
      ticket: ticketOf({ execution: { name: 'x', directory: '/w/x', assignment: '' } }) })
    expect(stray.map(variable => variable.key)).not.toContain('DSH_SUPERAGENT_GROUP_ID')
    expect(stray.map(variable => variable.key)).not.toContain('DSH_SUPERAGENT_REPO_ID')
  })

  it('passes the ticket\'s repository and group to the Source\'s values and lists new variables only with companion repositories', () => {
    const settings = settingsOf([{ id: 'web', project: 'acme/web' }])
    const sources = registryOf(settings)
    // The declared variables include the multi-repository ones once a Source configures companion repositories.
    expect(declaredVariables(sources, settings)[0]!.variables.map(variable => variable.key))
      .toEqual([...EXECUTOR_VARIABLES, ...REPO_VARIABLES, ...GROUP_VARIABLES].map(variable => variable.key))
    // Without companion repositories the declared list is the old one, even for a GitLab deployment.
    const single = settingsOf()
    expect(declaredVariables(registryOf(single), single)[0]!.variables.map(variable => variable.key)).toEqual(EXECUTOR_VARIABLES.map(variable => variable.key))
    // The environment outside a ticket names the primary repository's project, as before.
    expect(valuesOf(environmentOf({ deployment: testMultiRepoDeployment(), sources, settings })))
      .toMatchObject({ DSH_SUPERAGENT_GITLAB_PROJECT: 'acme/widgets', DSH_SUPERAGENT_GITLAB_PROJECT_ID: '42' })
    // A GitHub deployment's variables keep listing nothing new.
    const githubSettings = SettingsSchema.parse({ sources: { github: { enabled: true, config: { repository: 'acme/widgets', cli: 'gh' } } } })
    const githubSources = new SourceRegistry(() => githubSettings); githubSources.register(githubKind)
    expect(declaredVariables(githubSources, githubSettings)[0]!.variables.map(variable => variable.key)).toEqual(EXECUTOR_VARIABLES.map(variable => variable.key))
  })
})

it('composes a mixed GitLab + Gerrit worker environment without any Gerrit credential', async () => {
  const deployment = testMixedDeployment({ stateDir: dir, feishu: undefined, gitlab: testGitlab({ cli: '/bin/false' }) })
  await writeEnvironment(deployment, [])
  const bins = readdirSync(workerBin(dir)).sort()
  expect(bins).toContain('glab')
  expect(bins).not.toContain('gerrit')
  // GitLab's gh fail-shim wins the dedupe; no Gerrit CLI exists to call.
  expect(readFileSync(join(workerBin(dir), 'gh'), 'utf8')).toContain('use glab')
  const config = readFileSync(workerGitConfig(dir), 'utf8')
  expect(config).toContain('gitlab.example.com')
  expect(config).not.toContain('gerrit.example.com')
})
