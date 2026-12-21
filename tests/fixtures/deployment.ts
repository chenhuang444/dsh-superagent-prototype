/** Default deployment and machine fixtures for tests. */
import type { Volatile } from '@deepseek-ai/cordis'
import type { Deployment, GerritAccount, GitlabAccount, Machine, RepoAccount } from '../../src/deployment.ts'

/** Mutable Volatile reference for simulating live configuration updates. */
export const reference = <T>(value: T): Volatile<T> & { set(next: T): void } => {
  let current = value
  return { get: () => current as never, set: next => { current = next } }
}
export const testMachine = (overrides: Partial<Machine> = {}): Machine => ({
  stateDir: '/tmp/dsh-superagent-test', promptMaxChars: reference(100000), admissionContextMaxPages: reference(10),
  admissionContextTimeoutMs: reference(15000), forge: 'github', ...overrides,
})
/** A GitHub repository account for fixtures; `owner/name` defaults to the deployment's repository. */
export const testRepo = (id: string, project: string, overrides: Partial<RepoAccount> = {}): RepoAccount =>
  ({ id, forge: 'github', source: 'github', project, web: 'https://github.com', ...overrides })
/** A GitLab repository account for fixtures: `web` is project 43 on the test server; `main` takes the deployment's project id. */
export const testGitlabRepo = (id: string, project: string, overrides: Partial<RepoAccount> = {}): RepoAccount =>
  ({ id, forge: 'gitlab', source: 'gitlab', project, projectId: id === 'main' ? 42 : 43, defaultBranch: 'main',
    web: 'https://gitlab.example.com', ...overrides })
/** A GitHub deployment; `account` follows `github` and `repository` unless an override names it. */
export const testDeployment = (overrides: Partial<Deployment> = {}): Deployment => {
  const github = overrides.github ?? { cli: '/bin/false', login: 'agent-bot', noreply: '7+agent-bot@users.noreply.github.com' }
  const repository = overrides.repository ?? 'acme/widgets'
  const repos = overrides.repos ?? [testRepo('main', repository)]
  return {
    ...testMachine(), repository, repos, github,
    account: { kind: 'github', login: github.login, email: github.noreply, repository, web: 'https://github.com' },
    feishu: { cli: '/bin/false', botId: 'ou_bot', appId: 'cli_bot', brand: 'feishu', name: 'Widgets Bot' },
    ...overrides,
  }
}
/** The agent's account on `https://gitlab.example.com`, with project `acme/widgets` (id 42). */
export const testGitlab = (overrides: Partial<GitlabAccount> = {}): GitlabAccount => ({
  cli: '/bin/false', url: 'https://gitlab.example.com', host: 'gitlab.example.com', login: 'agent-bot', id: 7, email: 'agent-bot@example.com',
  projectId: 42, identity: 'dedicated', trigger: 'agent', accessLevel: 30, ...overrides,
})
/** A GitLab deployment of project `acme/widgets` on `https://gitlab.example.com`, with `repos` (default: just `main`). */
export const testGitlabDeployment = (overrides: Partial<Deployment> & { gitlab?: GitlabAccount } = {}): Deployment => {
  const gitlab = overrides.gitlab ?? testGitlab()
  const { github: _github, ...base } = testDeployment()
  const repository = overrides.repository ?? 'acme/widgets'
  const repos = overrides.repos ?? [testGitlabRepo('main', repository, { projectId: gitlab.projectId })]
  return {
    ...base, forge: 'gitlab', repository, repos, gitlab,
    account: { kind: 'gitlab', login: gitlab.login, email: gitlab.email, repository, web: gitlab.url },
    ...overrides,
  }
}
/** A Gerrit repository account for fixtures: primary `main` (or `gerrit` on a mixed deployment), companions configurable. */
export const testGerritRepo = (id: string, project: string, overrides: Partial<RepoAccount> = {}): RepoAccount =>
  ({ id, forge: 'gerrit', source: 'gerrit', connection: 'gerrit', project, defaultBranch: 'main', web: 'https://gerrit.example.com', ...overrides })
/** The agent's account on `https://gerrit.example.com`, with primary project `infra/widgets`. */
export const testGerrit = (overrides: Partial<GerritAccount> = {}): GerritAccount => ({
  url: 'https://gerrit.example.com', host: 'gerrit.example.com', web: 'https://gerrit.example.com', project: 'infra/widgets',
  login: 'agent-bot', accountId: 1000001, email: 'agent-bot@example.com', emails: ['agent-bot@example.com'],
  identity: 'dedicated', trigger: 'agent', credentialFile: '/tmp/gerrit.netrc', serviceUser: true, ...overrides,
})
/** A Gerrit-only deployment: primary repo `main` (`infra/widgets`), optional companions. */
export const testGerritDeployment = (overrides: Partial<Deployment> & { gerrit?: GerritAccount } = {}): Deployment => {
  const gerrit = overrides.gerrit ?? testGerrit()
  const { github: _github, gitlab: _gitlab, ...base } = testDeployment()
  const repository = overrides.repository ?? gerrit.project
  const repos = overrides.repos ?? [testGerritRepo('main', repository)]
  const account = { kind: 'gerrit' as const, login: gerrit.login, email: gerrit.email, repository, web: gerrit.url }
  return {
    ...base, forge: 'gerrit', repository, repos, gerrit, forges: ['gerrit'],
    connections: [{ id: 'gerrit', forge: 'gerrit', source: 'gerrit', account, web: gerrit.url }], account, ...overrides,
  }
}
/**
 * A mixed deployment: GitLab is the primary forge (`main` = `acme/widgets`, companions from `gitlabRepos`), and Gerrit is an
 * added connection whose primary repository is `gerrit` (companions from `gerritRepos`).
 */
export const testMixedDeployment = (overrides: Partial<Deployment> & { gitlab?: GitlabAccount; gerrit?: GerritAccount } = {}): Deployment => {
  const gitlab = overrides.gitlab ?? testGitlab()
  const gerrit = overrides.gerrit ?? testGerrit()
  const repository = overrides.repository ?? 'acme/widgets'
  const repos = overrides.repos ?? [
    testGitlabRepo('main', repository, { projectId: gitlab.projectId }),
    testGitlabRepo('web', 'acme/web', { projectId: 43 }),
    testGerritRepo('gerrit', gerrit.project),
    testGerritRepo('proto', 'infra/proto'),
  ]
  const account = { kind: 'gitlab' as const, login: gitlab.login, email: gitlab.email, repository, web: gitlab.url }
  const gerritAccount = { kind: 'gerrit' as const, login: gerrit.login, email: gerrit.email, repository: gerrit.project, web: gerrit.url }
  return {
    ...testGitlabDeployment({ gitlab, repository, repos: repos.filter(repo => repo.forge === 'gitlab') }),
    repos, gitlab, gerrit, forges: ['gitlab', 'gerrit'], account,
    connections: [{ id: 'gitlab', forge: 'gitlab', source: 'gitlab', account, web: gitlab.url },
      { id: 'gerrit', forge: 'gerrit', source: 'gerrit', account: gerritAccount, web: gerrit.url }],
    ...overrides,
  }
}
/** A GitLab deployment with companion repository `web` (`acme/web`, project id 43) besides `main` (`acme/widgets`, id 42). */
export const testMultiRepoDeployment = (overrides: Partial<Deployment> & { gitlab?: GitlabAccount } = {}): Deployment => {
  const gitlab = overrides.gitlab ?? testGitlab()
  const repository = overrides.repository ?? 'acme/widgets'
  return testGitlabDeployment({ ...overrides, repos: overrides.repos
    ?? [testGitlabRepo('main', repository, { projectId: gitlab.projectId }), testGitlabRepo('web', 'acme/web', { projectId: 43 })] })
}
/** The agent's account on a second GitLab server, `https://gitlab.legacy.example.com`, project `legacy/app` (id 101). */
export const testLegacyGitlab = (overrides: Partial<GitlabAccount> = {}): GitlabAccount => ({
  cli: '/bin/false', url: 'https://gitlab.legacy.example.com', host: 'gitlab.legacy.example.com', login: 'legacy-bot', id: 9,
  email: 'legacy-bot@example.com', projectId: 101, identity: 'dedicated', trigger: 'agent', accessLevel: 30, ...overrides,
})
/**
 * A GitLab deployment with two servers: the primary `main` (`acme/widgets`, id 42) plus companions `web` (`acme/web`, id 43),
 * and the additional `legacy` server (`legacy/app`, id 101) with companion `legacy-web` (`legacy/web`, id 102). The legacy
 * server's primary repository id is its server id, `legacy`.
 */
export const testMultiGitlabDeployment = (overrides: Partial<Deployment> & { gitlab?: GitlabAccount; legacy?: GitlabAccount } = {}): Deployment => {
  const { legacy: legacyOverride, ...rest } = overrides
  const gitlab = overrides.gitlab ?? testGitlab()
  const legacy = legacyOverride ?? testLegacyGitlab()
  const repository = overrides.repository ?? 'acme/widgets'
  const primaryAccount = { kind: 'gitlab' as const, login: gitlab.login, email: gitlab.email, repository, web: gitlab.url }
  const legacyAccount = { kind: 'gitlab' as const, login: legacy.login, email: legacy.email, repository: 'legacy/app', web: legacy.url }
  const repos = overrides.repos ?? [
    testGitlabRepo('main', repository, { projectId: gitlab.projectId, connection: 'gitlab' }),
    testGitlabRepo('web', 'acme/web', { projectId: 43, connection: 'gitlab' }),
    testGitlabRepo('legacy', 'legacy/app', { projectId: legacy.projectId, connection: 'legacy', web: legacy.url }),
    testGitlabRepo('legacy-web', 'legacy/web', { projectId: 102, connection: 'legacy', web: legacy.url }),
  ]
  return {
    ...testGitlabDeployment({ ...rest, gitlab, repository, repos: repos.filter(repo => repo.connection !== 'legacy') }),
    repos, gitlab, gitlabAccounts: { legacy },
    connections: [{ id: 'gitlab', forge: 'gitlab', source: 'gitlab', account: primaryAccount, web: gitlab.url },
      { id: 'legacy', forge: 'gitlab', source: 'gitlab', account: legacyAccount, web: legacy.url }],
  }
}
