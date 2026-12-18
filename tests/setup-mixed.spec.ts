/** Setting up a deployment that has both a GitLab primary connection and an added Gerrit connection. */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Config, machineOf, type Probe } from '../src/deployment.ts'
import { resolveDeployment, resolveSourceAccounts } from '../src/forge/index.ts'
import { setupChangedActive } from '../src/app/setup.ts'
import { SettingsSchema } from '../src/policy.ts'
import '../src/forge/gitlab.ts'
import '../src/forge/gerrit.ts'
import { AGENT, GERRIT_HOST, gerritApi } from './fixtures/gerrit.ts'

let dir: string
let path: string
let cli: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mixed-setup-'))
  mkdirSync(join(dir, 'bin')); mkdirSync(join(dir, 'state', 'worker-bin'), { recursive: true })
  cli = join(dir, 'bin', 'glab')
  writeFileSync(cli, '#!/bin/sh\nexit 1\n'); chmodSync(cli, 0o755)
  writeFileSync(join(dir, 'state', 'worker-bin', 'glab'), '#!/bin/sh\nexit 1\n'); chmodSync(join(dir, 'state', 'worker-bin', 'glab'), 0o755)
  path = [join(dir, 'state', 'worker-bin'), join(dir, 'bin')].join(':')
})
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

const USER = { id: 7, username: 'agent-bot', email: 'agent-bot@example.com', commit_email: 'agent-bot@users.example.com', public_email: null }
const project = (id: number, name: string) => ({ id, path_with_namespace: name, default_branch: 'main',
  permissions: { project_access: { access_level: 30 }, group_access: null } })
const fake = (answers: Record<string, unknown>): Probe => async argv => {
  const [program, api, flag, host, endpoint, ...rest] = argv
  if (program !== cli || api !== 'api' || flag !== '--hostname' || rest.length) throw new Error(`unexpected ${argv.join(' ')}`)
  const answer = answers[`${host} ${endpoint}`]
  if (answer === undefined) throw new Error('glab: 404 Not Found (HTTP 404)')
  return typeof answer === 'string' ? answer : JSON.stringify(answer)
}
const gitlabAnswers = () => ({ 'gitlab.example.com user': USER, 'gitlab.example.com projects/acme%2Fwidgets': project(42, 'acme/widgets'),
  'gitlab.example.com projects/acme%2Fweb': project(43, 'acme/web') })
const credential = () => {
  const file = join(dir, 'gerrit.netrc')
  writeFileSync(file, `machine ${GERRIT_HOST} login ${AGENT.login} password secret\n`, { mode: 0o600 })
  return file
}
const gerritRoutes = () => {
  const detail = { _account_id: AGENT.accountId, username: AGENT.login, name: 'Agent Bot', email: AGENT.email, tags: ['SERVICE_USER'] }
  const projectOf = (name: string) => ({ name, id: name })
  return {
    'GET accounts/self/detail': detail,
    'GET accounts/self/emails': [{ email: AGENT.email, preferred: true }, { email: 'bot@example.com' }],
    'GET accounts/self/groups': [{ name: 'Service Users' }],
    'GET projects/acme%2Fwidgets': projectOf('acme/widgets'),
    'GET projects/acme%2Fwidgets/HEAD': { ref: 'refs/heads/main' },
    'GET projects/acme%2Fweb': projectOf('acme/web'),
    'GET projects/acme%2Fweb/HEAD': { ref: 'refs/heads/master' },
    'GET projects/acme%2Fproto': projectOf('acme/proto'),
    'GET projects/acme%2Fproto/HEAD': { ref: 'refs/heads/main' },
  }
}
const settingsOf = (withGerrit: boolean, withCompanions = false) => SettingsSchema.parse({
  sources: {
    gitlab: { enabled: true, config: { url: 'https://gitlab.example.com', project: 'acme/widgets', cli: 'glab', ...withCompanions ? { repos: [{ id: 'web', project: 'acme/web' }] } : {} } },
    ...withGerrit ? { gerrit: { enabled: true, config: { url: AGENT.url, project: 'acme/widgets', credential: credential(), repos: withCompanions ? [{ id: 'proto', project: 'acme/proto' }] : [] } } } : {},
  },
})

describe('mixed GitLab + Gerrit setup', () => {
  it('resolves the primary GitLab connection and the added Gerrit connection into one repository catalog', async () => {
    const api = gerritApi(gerritRoutes())
    try {
      const machine = machineOf(Config({ stateDir: join(dir, 'state'), forge: 'gitlab' }))
      const deployment = await resolveDeployment(machine, settingsOf(true, true), fake(gitlabAnswers()), path)
      expect(deployment.forges).toEqual(['gitlab', 'gerrit'])
      expect(deployment.repository).toBe('acme/widgets')
      expect(deployment.account.kind).toBe('gitlab')
      expect(deployment.gerrit).toMatchObject({ project: 'acme/widgets', login: AGENT.login, accountId: AGENT.accountId, identity: 'dedicated', serviceUser: true })
      expect(deployment.repos.map(repo => `${repo.id}:${repo.forge}:${repo.project}`)).toEqual([
        'main:gitlab:acme/widgets', 'web:gitlab:acme/web', 'gerrit:gerrit:acme/widgets', 'proto:gerrit:acme/proto'])
      expect(deployment.repos.find(repo => repo.id === 'gerrit')).toMatchObject({ defaultBranch: 'main', connection: 'gerrit' })
      expect(deployment.connections?.map(item => item.id)).toEqual(['gitlab', 'gerrit'])
      expect(api.calls.map(call => call.path)).toContain('accounts/self/detail')
    } finally { api.stop() }
  })

  it('reads the Gerrit Source alone when that block is checked, even with a GitLab primary', async () => {
    const api = gerritApi(gerritRoutes())
    try {
      const machine = machineOf(Config({ stateDir: join(dir, 'state'), forge: 'gitlab' }))
      const gerrit = await resolveSourceAccounts(machine, settingsOf(true), 'gerrit', fake(gitlabAnswers()), path)
      expect(gerrit.gerrit).toMatchObject({ project: 'acme/widgets', identity: 'dedicated' })
      expect(gerrit.repos.map(repo => repo.id)).toEqual(['gerrit'])
    } finally { api.stop() }
  })

  it('treats an enabled, configured Gerrit Source as setup-read, and a disabled or empty one as not', async () => {
    const machine = machineOf(Config({ stateDir: join(dir, 'state'), forge: 'gitlab' }))
    const before = settingsOf(false)
    expect(setupChangedActive(before, settingsOf(true), machine)).toBe(true)
    const configured = settingsOf(true)
    const disabled = SettingsSchema.parse({ ...configured, sources: { ...configured.sources, gerrit: { ...configured.sources.gerrit!, enabled: false } } })
    expect(setupChangedActive(configured, disabled, machine)).toBe(true)
    const empty = SettingsSchema.parse({ ...configured, sources: { ...configured.sources, gerrit: { enabled: true, config: { url: '', project: '', credential: '', ca: '', repos: [] } } } })
    expect(setupChangedActive(before, empty, machine)).toBe(false)
    // A GitLab field stays setup-read for a mixed deployment too.
    const changedGitlab = SettingsSchema.parse({ ...configured, sources: { ...configured.sources, gitlab: { enabled: true, config: { ...configured.sources.gitlab!.config, project: 'acme/other' } } } })
    expect(setupChangedActive(configured, changedGitlab, machine)).toBe(true)
    // Gerrit polling settings are advanced Source fields: saving them applies without a setup restart.
    const changedPoll = SettingsSchema.parse({ ...configured, sources: { ...configured.sources, gerrit: { enabled: true, config: { ...configured.sources.gerrit!.config, pollSeconds: 120, failuresBeforeError: 5 } } } })
    expect(setupChangedActive(configured, changedPoll, machine)).toBe(false)
  })
})
