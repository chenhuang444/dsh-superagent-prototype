/**
 * The GitLab forge's worker environment: the `glab` shim (a dispatcher to the ticket's server when the Source has several
 * servers), the hint a blocked command prints, every server's credential lines and the check that a worker's git reads them,
 * and in personal mode the pre-push guard.
 */
import { gitlabAccountsOf, type GitlabAccount } from '../deployment.ts'
import { credentialHelper, gitQuote, runAsWorker, shellQuote, workerGitConfig } from '../infra/environment.ts'
import { SetupError } from '../setup.ts'
import type { ForgeEnvironment } from './types.ts'

/** The glab workers run: in personal mode the worker's (read-only API), else the agent's. */
const workerGlab = (gitlab: GitlabAccount): string => gitlab.identity === 'personal' && gitlab.workerCli ? gitlab.workerCli : gitlab.cli
/** The primary account, or a clear error if the environment is built for a deployment without one. */
const firstAccount = (accounts: readonly GitlabAccount[]): GitlabAccount => {
  const first = accounts[0]
  if (!first) throw new Error('This deployment has no GitLab account')
  return first
}
/** What workers' glab can do, for the messages that name it. */
const acts = (gitlab: GitlabAccount): string => gitlab.identity === 'personal'
  ? `use glab, which acts as ${gitlab.login} with read-only API access; post notes, open and update merge requests and resolve discussions through the gitlab_* tools`
  : `use glab, which acts as ${gitlab.login}`
/** The hint for a deployment with several GitLab servers, where a static blocked-command shim cannot name the ticket's account. */
const manyActs = 'use glab, which acts as the account of this ticket\'s GitLab server; post notes, open and update merge requests and resolve discussions through the gitlab_* tools'
/**
 * The personal mode pre-push guard: the push may not create or update a tag, delete a remote branch, or push to the remote's
 * default branch (`refs/remotes/<remote>/HEAD`, else `main` and `master`). git gives the remote's name as `$1` and one line
 * `<local ref> <local sha> <remote ref> <remote sha>` per ref in `$input`.
 */
const PRE_PUSH = [
  'remote=$1',
  'default=$(git symbolic-ref --quiet --short "refs/remotes/$remote/HEAD" 2>/dev/null); default=${default#"$remote/"}',
  'refuse() { echo "dsh-superagent: push refused: $1. Push only the ticket\'s own branch; a person merges, tags and deletes branches." >&2; exit 1; }',
  'printf \'%s\\n\' "$input" | { while read -r source sha ref old; do',
  '  [ -n "$ref" ] || continue',
  '  case "$ref" in refs/tags/*) refuse "$ref is a tag";; esac',
  '  case "$sha" in *[!0]*) ;; *) refuse "it deletes $ref";; esac',
  '  branch=${ref#refs/heads/}',
  '  if [ -n "$default" ]; then [ "$branch" != "$default" ] || refuse "$branch is the default branch of $remote"',
  '  else case "$branch" in main|master) refuse "$branch is a default branch";; esac; fi',
  'done; } || exit 1',
].join('\n')
/** The host name of a server address, without a port; the same as its host for an address without an explicit port. */
const hostnameOf = (gitlab: GitlabAccount): string => { try { return new URL(gitlab.url).hostname } catch { return gitlab.host } }
/** A server's host and hostname, longest first, so `old.gitlab.example.com` never resolves to `gitlab.example.com`. */
function hostPatterns(accounts: readonly GitlabAccount[]): { index: number; pattern: string }[] {
  const seen = new Set<string>()
  const patterns: { index: number; pattern: string }[] = []
  for (const [index, account] of accounts.entries()) {
    for (const pattern of [account.host, hostnameOf(account)]) {
      const key = pattern.toLowerCase()
      if (!key || seen.has(key)) continue
      seen.add(key)
      patterns.push({ index, pattern })
    }
  }
  return patterns.sort((left, right) => right.pattern.length - left.pattern.length)
}
/**
 * The worker's `glab`:
 * - one GitLab server: run that server's glab with `GITLAB_HOST` set, as before;
 * - several: choose the server from an argument naming one of its hosts (such as `--hostname` or `--repo`), else from the
 *   current repository's `origin` remote, else the primary server. The chosen account's glab and `GITLAB_HOST` then run.
 */
function glabShimBody(accounts: readonly GitlabAccount[], run: (program: string) => string): string {
  const runOn = (account: GitlabAccount) => [`GITLAB_HOST=${shellQuote(account.host)}`, 'export GITLAB_HOST', run(workerGlab(account))].join('\n')
  if (accounts.length <= 1) return runOn(firstAccount(accounts))
  const patterns = hostPatterns(accounts)
  const targetCase = (indent: string) => patterns.map(({ index, pattern }) =>
    `${indent}  *${shellQuote(pattern)}*) target=${shellQuote(String(index))}; break;;`).join('\n')
  const setupCase = (indent: string) => patterns.map(({ index, pattern }) =>
    `${indent}  *${shellQuote(pattern)}*) target=${shellQuote(String(index))};;`).join('\n')
  const branch = (index: number, label: string): string => {
    const account = accounts[index]!
    return [`  ${label})`, ...runOn(account).split('\n').map(line => `    ${line}`), '    ;;'].join('\n')
  }
  return [
    'target=',
    'for arg do',
    '  case "$arg" in',
    targetCase(''),
    '  esac',
    'done',
    'if [ -z "$target" ]; then',
    '  remote=$(git remote get-url origin 2>/dev/null) || remote=',
    '  case "$remote" in',
    setupCase('  '),
    '  esac',
    'fi',
    'case "$target" in',
    ...accounts.slice(1).map((_, offset) => branch(offset + 1, shellQuote(String(offset + 1)))),
    branch(0, '*'),
    'esac',
  ].join('\n')
}
/**
 * GitLab: `glab` is the workers' glab, pointed at the ticket's server through `GITLAB_HOST` so commands outside a clone of it
 * reach the same host; it also answers git's credential requests for every configured server's address. In personal mode that
 * is the worker's glab, whose token reads the API and pushes but cannot write through the API; the host keeps the agent's glab.
 * With several GitLab servers, each keeps its own glab and credentials, and the `glab` shim picks the server from the command
 * or the repository's origin remote.
 */
export const gitlabEnvironment: ForgeEnvironment = {
  commands: ['glab'],
  // `gh` fails, so a worker's habit of calling it never reaches the operator's own GitHub account.
  shims: (input, run, fail) => {
    const accounts = gitlabAccountsOf(input)
    const primary = firstAccount(accounts)
    const hint = accounts.length > 1 ? manyActs : acts(primary)
    return [{ name: 'glab', body: glabShimBody(accounts, run) },
      { name: 'gh', body: fail(`gh is unavailable: this installation's code host is GitLab; ${hint}.`) }]
  },
  blockedHint: input => { const accounts = gitlabAccountsOf(input); return accounts.length > 1 ? manyActs : acts(firstAccount(accounts)) },
  gitConfig: input => gitlabAccountsOf(input).flatMap(gitlab => {
    const { hostname } = new URL(gitlab.url)
    return [
      `[credential "${gitlab.url}"]`, `\thelper = ${gitQuote(credentialHelper(workerGlab(gitlab)))}`,
      `[url "${gitlab.url}/"]`, `\tinsteadOf = git@${hostname}:`, `\tinsteadOf = ssh://git@${hostname}/`,
    ]
  }),
  hooks: input => gitlabAccountsOf(input).some(gitlab => gitlab.identity === 'personal') ? [{ name: 'pre-push', body: PRE_PUSH }] : [],
  verify: async (input, subprocess, signal) => {
    const { stateDir } = input
    for (const gitlab of gitlabAccountsOf(input)) {
      // `-z` separates fields with NUL and never quotes paths.
      const helpers = (await runAsWorker(subprocess, ['git', 'config', '-z', '--show-origin', '--get-all', `credential.${gitlab.url}.helper`], stateDir,
        AbortSignal.any([signal, AbortSignal.timeout(60_000)])).catch(() => '')).split('\0')
      if (helpers.join('\0') !== [`file:${workerGitConfig(stateDir)}`, credentialHelper(workerGlab(gitlab)), ''].join('\0')) {
        throw new SetupError('gitlabGitTooOld', { url: gitlab.url })
      }
    }
  },
}
