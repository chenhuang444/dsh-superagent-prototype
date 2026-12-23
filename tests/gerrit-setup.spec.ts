import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Config, machineOf } from '../src/deployment.ts'
import { forgeOf } from '../src/forge/index.ts'
import { gerritForge, resolveGerrit } from '../src/forge/gerrit.ts'
import { gerritEnvironment } from '../src/forge/gerrit-environment.ts'
import { AGENT, agentAccount, gerritApi, GERRIT_HOST, GERRIT_URL, refused, testGerrit, testGerritDeployment } from './fixtures/gerrit.ts'

let dir: string
let netrc: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'gerrit-setup-'))
  netrc = join(dir, 'netrc')
  writeFileSync(netrc, `machine ${GERRIT_HOST} login agent-bot password s3cret\n`, { mode: 0o600 })
})
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })
const machine = (forge: 'gerrit' | 'gitlab' | 'github' = 'gerrit') => machineOf(Config({ stateDir: join(dir, 'state'), forge }))
const cfg = () => ({ url: GERRIT_URL, project: 'acme/widgets', credential: netrc })
/** The Gerrit answers of a healthy service account on `acme/widgets`, overridable per path. */
const answers = (overrides: Record<string, unknown> = {}) => ({
  'accounts/self/detail': { _account_id: 1000096, username: 'agent-bot', email: 'agent-bot@example.com', name: 'Agent Bot', tags: ['SERVICE_USER'] },
  'accounts/self/emails': [{ email: 'agent-bot@example.com', preferred: true }, { email: 'bot@example.com' }],
  'accounts/self/groups': [{ id: 'g1', name: 'Service Users' }],
  'projects/acme%2Fwidgets': { name: 'acme/widgets', id: 'p1' },
  'projects/acme%2Fwidgets/HEAD': { ref: 'refs/heads/main' },
  ...overrides,
})
/** Installs the fake transport and resolves the Gerrit connection; returns the deployment and the recorded calls. */
async function resolve(overrides: Record<string, unknown> = {}, configOverrides: Record<string, unknown> = {}, primary = true) {
  const api = gerritApi(answers(overrides))
  const deployment = await resolveGerrit(machine(primary ? 'gerrit' : 'gitlab'), { ...cfg(), ...configOverrides }, undefined, undefined, primary)
  return { deployment, api }
}
const fails = async (code: string, values: Record<string, unknown>, overrides: Record<string, unknown> = {}, configOverrides: Record<string, unknown> = {}) => {
  gerritApi(answers(overrides))
  return expect(resolveGerrit(machine(), { ...cfg(), ...configOverrides }, undefined, undefined, true)).rejects.toMatchObject({ place: 'gerrit', code, values: expect.objectContaining(values) })
}

describe('Gerrit setup', () => {
  it('resolves the service account, project, default branch and connection from Gerrit\'s REST API alone', async () => {
    const { deployment, api } = await resolve()
    expect(api.reads()).toEqual(['accounts/self/detail', 'accounts/self/emails', 'accounts/self/groups', 'projects/acme%2Fwidgets', 'projects/acme%2Fwidgets/HEAD'])
    // `/accounts/self` may 404 on some instances and is never read.
    expect(api.reads()).not.toContain('accounts/self')
    expect(api.calls.every(call => call.method === 'GET' && call.login === 'agent-bot')).toBe(true)
    expect(deployment).toMatchObject({ forge: 'gerrit', repository: 'acme/widgets',
      repos: [{ id: 'main', forge: 'gerrit', source: 'gerrit', connection: 'gerrit', project: 'acme/widgets', defaultBranch: 'main', web: GERRIT_URL }],
      gerrit: { url: GERRIT_URL, host: GERRIT_HOST, web: GERRIT_URL, project: 'acme/widgets', login: 'agent-bot', accountId: 1000096,
        email: 'agent-bot@example.com', emails: ['agent-bot@example.com', 'bot@example.com'], identity: 'dedicated', trigger: 'agent',
        credentialFile: netrc, serviceUser: true },
      account: { kind: 'gerrit', login: 'agent-bot', email: 'agent-bot@example.com', repository: 'acme/widgets', web: GERRIT_URL },
      forges: ['gerrit'],
      connections: [{ id: 'gerrit', forge: 'gerrit', source: 'gerrit', account: { kind: 'gerrit', login: 'agent-bot', email: 'agent-bot@example.com',
        repository: 'acme/widgets', web: GERRIT_URL }, web: GERRIT_URL }] })
    expect(deployment).not.toHaveProperty('github')
    expect(deployment).not.toHaveProperty('gitlab')
    expect(deployment.gerrit).not.toHaveProperty('caFile')
  })
  it('prefers the listed preferred email, then the detail email, then the first listed email', async () => {
    const emailOf = async (overrides: Record<string, unknown>) => (await resolve(overrides)).deployment.gerrit!
    expect((await emailOf({ 'accounts/self/emails': [{ email: 'second@example.com' }, { email: 'first@example.com', preferred: true }] })).email).toBe('first@example.com')
    const onlyListed = await emailOf({ 'accounts/self/detail': { _account_id: 1000096, username: 'agent-bot', tags: ['SERVICE_USER'] },
      'accounts/self/emails': [{ email: 'only@example.com' }] })
    expect(onlyListed).toMatchObject({ email: 'only@example.com', emails: ['only@example.com'] })
    const detailEmail = await emailOf({ 'accounts/self/detail': { _account_id: 1000096, username: 'agent-bot', email: 'detail@example.com' }, 'accounts/self/emails': [] })
    expect(detailEmail).toMatchObject({ email: 'detail@example.com', emails: ['detail@example.com'] })
    // A detail email not in the email list is kept as an additional address, after the preferred one.
    const both = await emailOf({ 'accounts/self/detail': { _account_id: 1000096, username: 'agent-bot', email: 'detail@example.com' },
      'accounts/self/emails': [{ email: 'listed@example.com', preferred: true }] })
    expect(both.emails).toEqual(['listed@example.com', 'detail@example.com'])
  })
  it('falls back to username, emails and groups, resolving the account id by a username query when detail is missing', async () => {
    const { deployment, api } = await resolve({
      'accounts/self/detail': undefined,
      'accounts/self/username': JSON.stringify('agent-bot'),
      'accounts/self/emails': [{ email: 'agent-bot@example.com', preferred: true }],
      'accounts/self/groups': [{ id: 'g1', name: 'Service Users' }],
      'accounts/?q=username%3Aagent-bot': [{ _account_id: 1000096, username: 'agent-bot' }],
    })
    expect(api.reads()).toContain('accounts/self/username')
    expect(api.reads()).toContain('accounts/?q=username%3Aagent-bot')
    expect(deployment.gerrit).toMatchObject({ login: 'agent-bot', accountId: 1000096, email: 'agent-bot@example.com', serviceUser: true })
    expect(deployment.gerrit!.emails).toEqual(['agent-bot@example.com'])
  })
  it('reads a missing username from the username endpoint, accepting either a string or a username object, and queries by email when needed', async () => {
    const objectForm = await resolve({ 'accounts/self/detail': { _account_id: 1000096, email: 'agent-bot@example.com', tags: ['SERVICE_USER'] },
      'accounts/self/username': { username: 'agent-bot' } })
    expect(objectForm.deployment.gerrit).toMatchObject({ login: 'agent-bot', accountId: 1000096 })
    expect(objectForm.api.reads()).toContain('accounts/self/username')
    expect(objectForm.api.reads().some(path => path.startsWith('accounts/?q='))).toBe(false)
    const byEmail = await resolve({ 'accounts/self/detail': undefined, 'accounts/self/username': undefined,
      'accounts/self/emails': [{ email: 'agent-bot@example.com', preferred: true }], 'accounts/self/groups': [],
      'accounts/?q=username%3Aagent-bot': [], 'accounts/?q=email%3Aagent-bot%40example.com': [{ _account_id: 1000096, email: 'agent-bot@example.com' }] })
    expect(byEmail.deployment.gerrit).toMatchObject({ login: 'agent-bot', accountId: 1000096 })
    expect(byEmail.api.reads()).toContain('accounts/?q=email%3Aagent-bot%40example.com')
  })
  it('uses the account details when a response is missing fields, and reports no account when nothing identifies one', async () => {
    gerritApi(answers({ 'accounts/self/detail': undefined, 'accounts/self/username': undefined, 'accounts/self/emails': undefined, 'accounts/self/groups': undefined }))
    await expect(resolveGerrit(machine(), cfg(), undefined, undefined, true)).rejects.toMatchObject({ place: 'gerrit', code: 'gerritNoAccount', values: { host: GERRIT_HOST } })
    // A single query result is taken even when it omits the queried field.
    const { deployment } = await resolve({ 'accounts/self/detail': undefined, 'accounts/self/username': undefined,
      'accounts/self/emails': [{ email: 'agent-bot@example.com', preferred: true }], 'accounts/self/groups': [], 'accounts/?q=username%3Aagent-bot': [{ _account_id: 1000096 }] })
    expect(deployment.gerrit).toMatchObject({ accountId: 1000096, login: 'agent-bot', email: 'agent-bot@example.com' })
  })
  it('refuses a service user under personal identity, by tag or by the Service Users group, and allows an ordinary account', async () => {
    await expect(resolve({}, { identity: 'personal' })).rejects.toMatchObject({ place: 'gerrit', code: 'gerritPersonalServiceUser', values: { account: 'agent-bot' } })
    // The group check catches a Gerrit that does not set the tag yet.
    await expect(resolve({ 'accounts/self/detail': { _account_id: 1000096, username: 'agent-bot', email: 'agent-bot@example.com' } }, { identity: 'personal' }))
      .rejects.toMatchObject({ code: 'gerritPersonalServiceUser' })
    const person = await resolve({ 'accounts/self/detail': { _account_id: 1000005, username: 'alice', email: 'alice@example.com' },
      'accounts/self/emails': [{ email: 'alice@example.com', preferred: true }], 'accounts/self/groups': [{ id: 'g2', name: 'Developers' }] },
      { identity: 'personal', trigger: 'hey' })
    expect(person.deployment.gerrit).toMatchObject({ login: 'alice', accountId: 1000005, identity: 'personal', trigger: 'hey', serviceUser: false, emails: ['alice@example.com'] })
    // A dedicated account that is not a service user is allowed (setup warns through the Source facts instead).
    const ordinary = await resolve({ 'accounts/self/detail': { _account_id: 1000005, username: 'alice', email: 'alice@example.com' },
      'accounts/self/emails': [{ email: 'alice@example.com', preferred: true }], 'accounts/self/groups': [] })
    expect(ordinary.deployment.gerrit).toMatchObject({ identity: 'dedicated', serviceUser: false })
  })
  it('keeps the port in the host and matches a netrc machine written without it', async () => {
    const url = 'https://gerrit.example.com:8443'
    const { deployment } = await resolve({}, { url })
    expect(deployment.gerrit).toMatchObject({ url, host: 'gerrit.example.com:8443', web: url })
    expect(deployment.repos[0]!.web).toBe(url)
    // A netrc entry with the port matches as well.
    writeFileSync(netrc, 'machine gerrit.example.com:8443 login agent-bot password s3cret\n', { mode: 0o600 })
    expect((await resolve({}, { url })).deployment.gerrit).toMatchObject({ login: 'agent-bot', accountId: 1000096 })
  })
  it('names a secondary Gerrit connection\'s primary repository `gerrit` and primary deployments `main`', async () => {
    const extra = await resolve({}, {}, false)
    expect(extra.deployment.repos.map(repo => [repo.id, repo.project])).toEqual([['gerrit', 'acme/widgets']])
    expect(extra.deployment.repos[0]).toMatchObject({ forge: 'gerrit', source: 'gerrit', connection: 'gerrit' })
    expect(extra.deployment.connections).toEqual([expect.objectContaining({ id: 'gerrit', forge: 'gerrit', source: 'gerrit' })])
    expect(extra.deployment.forges).toEqual(['gerrit'])
    // The machine's primary forge is not Gerrit, yet the account it resolves is the Gerrit one for the merge.
    expect(extra.deployment.gerrit?.project).toBe('acme/widgets')
    expect(extra.deployment.account).toMatchObject({ kind: 'gerrit', repository: 'acme/widgets' })
  })
})

describe('companion repositories', () => {
  const repoAnswers = (overrides: Record<string, unknown> = {}) => ({
    'projects/acme%2Fweb': { name: 'acme/web', id: 'p2' }, 'projects/acme%2Fweb/HEAD': { ref: 'refs/heads/develop' },
    'projects/acme%2Fold-web': { name: 'acme/web', id: 'p2' }, 'projects/acme%2Fold-web/HEAD': { ref: 'refs/heads/develop' },
    'projects/proto': { name: 'proto', id: 'p3' }, 'projects/proto/HEAD': { ref: 'refs/heads/master' },
    ...overrides,
  })
  it('resolves configured companions in order with their own default branches, canonical names and overrides', async () => {
    const { deployment } = await resolve(repoAnswers(), { repos: [{ id: 'web', project: 'acme/old-web', description: 'Web UI', prepare: 'pnpm i', cleanup: '  ' },
      { id: 'proto', project: 'proto' }] })
    expect(deployment.repos.map(repo => [repo.id, repo.project, repo.defaultBranch])).toEqual([['main', 'acme/widgets', 'main'], ['web', 'acme/web', 'develop'], ['proto', 'proto', 'master']])
    expect(deployment.repos[1]).toMatchObject({ description: 'Web UI', prepare: 'pnpm i', forge: 'gerrit', source: 'gerrit', connection: 'gerrit', web: GERRIT_URL })
    expect(deployment.repos[1]).not.toHaveProperty('cleanup')
    expect(deployment.repos[2]).not.toHaveProperty('description')
    expect(deployment.repository).toBe('acme/widgets')
  })
  it('resolves an optional target branch for the primary project and companions, omitting it when empty', async () => {
    const { deployment } = await resolve(repoAnswers(), { targetBranch: 'feat/i18n',
      repos: [{ id: 'web', project: 'acme/web', targetBranch: 'feat/web' }, { id: 'proto', project: 'proto', targetBranch: '  ' }] })
    expect(deployment.repos.map(repo => [repo.id, repo.defaultBranch, repo.targetBranch])).toEqual([
      ['main', 'main', 'feat/i18n'], ['web', 'develop', 'feat/web'], ['proto', 'master', undefined]])
    expect(deployment.repos[2]).not.toHaveProperty('targetBranch')
    const plain = await resolve(repoAnswers(), { repos: [{ id: 'web', project: 'acme/web' }] })
    expect(plain.deployment.repos[0]).not.toHaveProperty('targetBranch')
    // Branch names the host cannot use are refused by the configuration schema before any Gerrit call.
    await expect(resolve(repoAnswers(), { targetBranch: 'bad branch' })).rejects.toThrow('a branch name such as feat/i18n')
    await expect(resolve(repoAnswers(), { repos: [{ id: 'web', project: 'acme/web', targetBranch: '..' }] })).rejects.toThrow('a branch name such as feat/i18n')
  })
  it('falls back to master when a project\'s HEAD cannot be read, and refuses a HEAD ref that is not a branch', async () => {
    const fallback = await resolve({ 'projects/acme%2Fwidgets/HEAD': undefined })
    expect(fallback.deployment.repos[0]!.defaultBranch).toBe('master')
    const empty = await resolve({ 'projects/acme%2Fwidgets/HEAD': {} })
    expect(empty.deployment.repos[0]!.defaultBranch).toBe('master')
    await fails('gerritHeadUnknown', { project: 'acme/widgets' }, { 'projects/acme%2Fwidgets/HEAD': { ref: 'refs/meta/config' } })
  })
  it('rejects reserved and repeated companion ids before probing any project, and repeated projects', async () => {
    for (const id of ['main', 'gerrit', 'changes']) {
      await fails('gerritRepoReservedId', { repo: id, reserved: 'main, gerrit, changes' }, {}, { repos: [{ id, project: 'acme/other' }] })
    }
    await fails('gerritRepoDuplicateId', { repo: 'web' }, {}, { repos: [{ id: 'web', project: 'acme/web' }, { id: 'web', project: 'acme/web2' }] })
    await fails('gerritRepoDuplicateProject', { project: 'acme/widgets', repo: 'web' }, {}, { repos: [{ id: 'web', project: 'acme/widgets' }] })
    await fails('gerritRepoDuplicateProject', { project: 'acme/web', repo: 'web2' }, repoAnswers(), { repos: [{ id: 'web', project: 'acme/web' }, { id: 'web2', project: 'acme/web' }] })
    // A companion configured under the primary's canonical name after a rename, and a renamed companion colliding with another.
    await fails('gerritRepoDuplicateProject', { project: 'acme/widgets', repo: 'web' }, { 'projects/acme%2Fwidgets': { name: 'acme/widgets' } },
      { repos: [{ id: 'web', project: 'acme/widgets' }] })
    await fails('gerritRepoDuplicateProject', { project: 'acme/web', repo: 'web2' },
      { 'projects/acme%2Fweb': { name: 'acme/web' }, 'projects/acme%2Fother': { name: 'acme/web' } },
      { repos: [{ id: 'web', project: 'acme/web' }, { id: 'web2', project: 'acme/other' }] })
  })
  it('names unreadable and unreported companion projects, keeping the configured project and repository id', async () => {
    await fails('gerritRepoUnreadable', { account: 'agent-bot', project: 'acme/web', repo: 'web' }, {}, { repos: [{ id: 'web', project: 'acme/web' }] })
    await fails('gerritRepoUnreported', { project: 'acme/web', repo: 'web' }, { 'projects/acme%2Fweb': { id: 'p2' } }, { repos: [{ id: 'web', project: 'acme/web' }] })
  })
})

describe('configuration and credential checks', () => {
  it('names what setup needs, in order, and validates the configured address and project', async () => {
    await fails('gerritUrlUnset', {}, {}, { url: '' })
    await fails('gerritProjectUnset', {}, {}, { project: '' })
    await fails('gerritCredentialUnset', {}, {}, { credential: '' })
    for (const url of ['http://gerrit.example.com', 'https://gerrit.example.com/', 'https://gerrit.example.com/gerrit', 'gerrit.example.com']) {
      await expect(resolveGerrit(machine(), { ...cfg(), url }, undefined, undefined, true)).rejects.toThrow('https://host[:port]')
    }
    for (const project of ['acme/', '/acme/widgets', 'acme/wid gets', 'a//b']) {
      await expect(resolveGerrit(machine(), { ...cfg(), project }, undefined, undefined, true)).rejects.toThrow('project name')
    }
  })
  it('requires the credential file to be an absolute, regular, non-symlink file readable only by its owner, with a netrc entry for the host', async () => {
    await fails('gerritCredentialFile', { host: GERRIT_HOST }, {}, { credential: 'netrc' })
    const missing = join(dir, 'missing')
    await fails('gerritCredentialMissing', {}, {}, { credential: missing })
    const link = join(dir, 'link')
    symlinkSync(netrc, link)
    await fails('gerritCredentialFile', { host: GERRIT_HOST }, {}, { credential: link })
    const loose = join(dir, 'loose')
    writeFileSync(loose, `machine ${GERRIT_HOST} login agent-bot password s3cret\n`, { mode: 0o644 })
    chmodSync(loose, 0o644)
    await fails('gerritCredentialFile', { host: GERRIT_HOST }, {}, { credential: loose })
    const wrongHost = join(dir, 'wrong')
    writeFileSync(wrongHost, 'machine other.example login agent-bot password s3cret\n', { mode: 0o600 })
    await fails('gerritCredentialFile', { host: GERRIT_HOST }, {}, { credential: wrongHost })
    const noPassword = join(dir, 'nopass')
    writeFileSync(noPassword, `machine ${GERRIT_HOST} login agent-bot\n`, { mode: 0o600 })
    await fails('gerritCredentialFile', { host: GERRIT_HOST }, {}, { credential: noPassword })
  })
  it('requires the optional CA file to be an absolute, readable PEM certificate', async () => {
    const ca = join(dir, 'ca.pem')
    writeFileSync(ca, '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n')
    const { deployment, api } = await resolve({}, { ca })
    expect(deployment.gerrit).toMatchObject({ caFile: ca })
    expect(api.calls[0]!.ca).toBe(ca)
    await fails('gerritCaInvalid', { file: 'ca.pem' }, {}, { ca: 'ca.pem' })
    await fails('gerritCaInvalid', { file: join(dir, 'missing.pem') }, {}, { ca: join(dir, 'missing.pem') })
    const text = join(dir, 'not.pem')
    writeFileSync(text, 'not a certificate')
    await fails('gerritCaInvalid', { file: text }, {}, { ca: text })
  })
  it('reports a refused credential as gerritAuthFailed with the HTTP status, on the detail read and on fallbacks', async () => {
    await fails('gerritAuthFailed', { host: GERRIT_HOST, status: '401' }, { 'accounts/self/detail': refused(401, 'Invalid credentials') })
    await fails('gerritAuthFailed', { host: GERRIT_HOST, status: '401' }, { 'accounts/self/detail': undefined, 'accounts/self/username': refused(401, '') })
    await fails('gerritAuthFailed', { host: GERRIT_HOST, status: '401' }, { 'projects/acme%2Fwidgets': refused(401, '') })
    await fails('gerritAuthFailed', { host: GERRIT_HOST, status: '403' }, { 'projects/acme%2Fwidgets': refused(403, '') })
  })
  it('names unreadable and unreported projects', async () => {
    await fails('gerritProjectUnreadable', { account: 'agent-bot', project: 'acme/widgets' }, { 'projects/acme%2Fwidgets': undefined })
    await fails('gerritProjectUnreported', { project: 'acme/widgets' }, { 'projects/acme%2Fwidgets': { id: 'p1' } })
  })
})

describe('forge registration and worker environment', () => {
  it('registers the Gerrit forge with its review parameter, resources, reads and skill', () => {
    expect(forgeOf('gerrit')).toBe(gerritForge)
    expect(gerritForge).toMatchObject({ kind: 'gerrit', source: 'gerrit',
      setupFields: ['url', 'project', 'credential', 'ca', 'identity', 'trigger', 'targetBranch', 'repos'], skill: 'gerrit',
      resource: { prefix: 'gerrit/' }, review: { param: { name: 'change_number' } } })
    expect(gerritForge.review.param.describe({ kind: 'gerrit', login: 'agent-bot', email: '', repository: '', web: '' })).toContain('agent-bot')
    expect(gerritForge.threadExample).toBe('gerrit:<number>')
  })
  it('gives a Gerrit-only worker gh and glab fail shims, no Gerrit credential lines, no hooks and a no-op verify', async () => {
    const fail = (message: string) => `fail:${message}`
    const shims = gerritEnvironment.shims(testGerritDeployment(), () => 'run', fail)
    expect(shims.map(shim => shim.name)).toEqual(['gh', 'glab'])
    for (const shim of shims) expect(shim.body).toContain('Gerrit')
    expect(gerritEnvironment.commands).toEqual([])
    expect(gerritEnvironment.gitConfig(testGerritDeployment())).toEqual([])
    expect(gerritEnvironment.hooks).toBeUndefined()
    await expect(gerritEnvironment.verify(testGerritDeployment(), {} as never, new AbortController().signal)).resolves.toBeUndefined()
    // The blocked-command hint speaks of the host tools, not a Gerrit CLI.
    expect(gerritEnvironment.blockedHint(testGerritDeployment())).toContain('gerrit_upload')
  })
  it('omits gh or glab fail shims when another active forge already provides them, and keeps the deployment\'s own account', () => {
    const mixed = testGerritDeployment({ github: { cli: '/bin/gh', login: 'bot', noreply: 'bot@users.noreply.github.com' } })
    expect(gerritEnvironment.shims(mixed, () => 'run', message => message).map(shim => shim.name)).toEqual(['glab'])
    const withGitlab = testGerritDeployment({ gitlab: { cli: '/bin/glab', url: 'https://gitlab.example.com', host: 'gitlab.example.com', login: 'bot', id: 7,
      email: 'bot@example.com', projectId: 42, identity: 'dedicated', trigger: 'agent', accessLevel: 30 } })
    expect(gerritEnvironment.shims(withGitlab, () => 'run', message => message).map(shim => shim.name)).toEqual(['gh'])
    const both = testGerritDeployment({ github: { cli: '/bin/gh', login: 'bot', noreply: 'bot@users.noreply.github.com' }, gitlab: withGitlab.gitlab })
    expect(gerritEnvironment.shims(both, () => 'run', message => message)).toEqual([])
  })
})

it('keeps the agent account fixture consistent with the setup answers', () => {
  expect(agentAccount()).toMatchObject({ _account_id: AGENT.accountId, username: AGENT.login, email: AGENT.email })
  expect(testGerrit().identity).toBe('dedicated')
})
