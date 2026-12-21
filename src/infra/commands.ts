/** Subprocess wrapper for running gh, glab, lark-cli, and git commands under the deployment's configured accounts. */
import { execFile } from 'node:child_process'
import { basename } from 'node:path'
import { promisify } from 'node:util'
import { z } from 'zod'
import { gerritOf, githubOf, gitlabForRepo, repoOf, type Deployment, type RepoAccount } from '../deployment.ts'
import { gerritRequest } from '../forge/gerrit-http.ts'

const exec = promisify(execFile)
const TIMEOUT_MS = 90_000
/**
 * Error thrown by Commands when a CLI invocation fails, capturing stderr diagnostics, API error codes, and exit status without echoing command arguments.
 * Source channels and pollers inspect its code to distinguish deleted conversations from retryable failures.
 */
export class CliError extends Error {
  constructor(message: string, readonly code?: number, readonly exitCode?: number) { super(message) }
}
/** Extracts a sanitized error from a failed subprocess without echoing argv, which may contain message text. */
export function commandError(error: unknown, program = 'command'): Error {
  if (error instanceof Error && error.name === 'AbortError') return error
  const exitCode = error && typeof error === 'object' && 'code' in error && typeof error.code === 'number' ? error.code : undefined
  if (error && typeof error === 'object' && 'stderr' in error && typeof error.stderr === 'string') {
    const stderr = error.stderr.trim()
    let parsed: { error?: { code?: number; message?: string } } | undefined
    try { parsed = JSON.parse(stderr.slice(stderr.indexOf('{'))) as typeof parsed }
    catch { /* Non-JSON CLI diagnostics are retained below. */ }
    const code = parsed?.error?.code
    if (parsed?.error?.message) return new CliError(`${parsed.error.message}${code ? ` (${code})` : ''}`, code, exitCode)
    // `gh` exits non-zero on HTTP errors (such as `gh: Not Found (HTTP 404)`) and on `gh: HTTP 304`, which ETag polling relies on;
    // `glab api` prints `glab: <message> (HTTP <status>)` or `glab: HTTP <status>` the same way.
    if (stderr) return new CliError(stderr.slice(0, 2000), Number(/\bHTTP (\d{3})\b/.exec(stderr)?.[1]) || undefined, exitCode)
  }
  return new CliError(`${basename(program)} ${ended(error)}`, undefined, exitCode)
}
function ended(error: unknown): string {
  const { killed, signal, code } = (error ?? {}) as { killed?: boolean; signal?: string | null; code?: unknown }
  if (code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return 'printed more output than it may'
  // `execFile` timeout terminates the process with SIGTERM and sets `killed: true`.
  if (killed && signal === 'SIGTERM') return `timed out after ${TIMEOUT_MS / 1000} s`
  if (signal) return `was stopped by ${signal}`
  if (typeof code === 'number') return `exited with code ${code}`
  return typeof code === 'string' ? `could not run: ${code}` : 'failed'
}
/**
 * A failed `meegle` call. `reason` is the server's error name from `error=<Name>` in its message (such as `WorkItemNotFound`),
 * `signedOut` when the profile has no login (its business commands do not exist then), or `failed`.
 */
export class MeegoError extends Error {
  constructor(message: string, readonly reason: string) { super(message) }
}
/** Reads a `meegle` failure: its JSON error envelope, whose outer `retryable` is not reliable, or its plain diagnostics. */
export function meegoError(error: unknown): unknown {
  if (!(error instanceof CliError)) return error
  if (/unknown command "/.test(error.message)) return new MeegoError(error.message, 'signedOut')
  return new MeegoError(error.message, /\berror=(\w+)/.exec(error.message)?.[1] ?? 'failed')
}
export interface Tally { skipped: number }
/** Parses array elements against a schema, skipping invalid items and incrementing `tally.skipped`. */
export function validItems<T>(item: z.ZodType<T>, list: readonly unknown[], tally?: Tally): T[] {
  const items = list.flatMap(value => { const parsed = item.safeParse(value); return parsed.success ? [parsed.data] : [] })
  if (tally) tally.skipped += list.length - items.length
  return items
}
/** Whether an API path leaves the repository or project it is relative to: absolute, a URL, or with a `.` or `..` part. */
const outside = (path: string): boolean => /^\/|^[a-z]+:|(^|\/)\.\.?(\/|\?|$)/i.test(path)
/** Rewrites Feishu error 232011 (bot not in chat) with remediation instructions. */
function membership(error: unknown): unknown {
  if (!(error instanceof CliError) || error.code !== 232011) return error
  const hint = 'The Feishu bot is not a member of the chat. Add the bot in the chat settings, then retry.'
  return new CliError(hint, error.code, error.exitCode)
}
/**
 * Executes gh, lark-cli, and git subprocesses with deployment account credentials, timeouts, and abort signals.
 * Restricts GitHub API calls to the configured repository and translates CLI failures into CliError instances for Sources, MasterAssessor, Outbox, and Settings.
 */
export class Commands {
  /**
   * @param resolved - returns the resolved deployment setup, or throws while setup is still pending.
   * @param environment - variables overriding `process.env` for every command (such as isolated git settings).
   * @param repoId - the repository of the deployment this instance addresses (`main` unless bound by `withRepo`).
   */
  constructor(private readonly resolved: () => Deployment, private readonly environment: Record<string, string | undefined>, private readonly signal: AbortSignal,
    private readonly repoId: string = 'main') {}
  get deployment(): Deployment { return this.resolved() }
  /** The primary repository's project path; callers working on another repository use `repo`. */
  get repository(): string { return this.deployment.repository }
  /** The repository this instance is scoped to. @throws Error for an unknown repository id */
  get repo(): RepoAccount { return repoOf(this.deployment, this.repoId) }
  /**
   * Returns Commands scoped to the deployment's repository `repoId` (`main` by default); GitLab calls then address that
   * repository's project. @throws Error for an unknown repository id
   */
  withRepo(repoId: string): Commands {
    repoOf(this.deployment, repoId)
    return repoId === this.repoId ? this : new Commands(this.resolved, this.environment, this.signal, repoId)
  }
  withSignal(signal?: AbortSignal): Commands { return signal ? new Commands(this.resolved, this.environment, AbortSignal.any([this.signal, signal]), this.repoId) : this }
  async run(program: string, args: string[], cwd?: string): Promise<string> {
    try {
      const { stdout } = await exec(program, args, { cwd, signal: this.signal, timeout: TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024,
        env: { ...process.env, ...this.environment, GH_PROMPT_DISABLED: '1', GLAB_CHECK_UPDATE: 'false', NO_PROMPT: '1',
          LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1', LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1' } })
      return stdout
    } catch (error) { throw commandError(error, program) }
  }
  /** Runs the agent's GitHub CLI and parses its JSON output; callers should prefer `api`, which is restricted to the configured repository and validates output. */
  async gh<T>(args: string[]): Promise<T> { return JSON.parse(await this.run(githubOf(this.deployment).cli, args)) as T }
  /**
   * Calls the GitHub API on a path within the configured repository, validating JSON output when a schema is provided
   * or returning raw CLI output (such as raw files or `--include` headers) when omitted.
   * @throws CliError with GitHub's HTTP status as `code` on failure.
   */
  async api<T>(schema: z.ZodType<T>, path: string, ...flags: string[]): Promise<T>
  async api(path: string, ...flags: string[]): Promise<string>
  async api<T>(schema: z.ZodType<T> | string, ...rest: string[]): Promise<T | string> {
    if (typeof schema === 'string') return this.run(githubOf(this.deployment).cli, ['api', this.path(schema), ...rest])
    const [path = '', ...flags] = rest
    return schema.parse(await this.gh(['api', this.path(path), ...flags]))
  }
  /** Fetches all pages of a GitHub API list within the configured repository, skipping items that fail schema validation. */
  async pages<T>(item: z.ZodType<T>, path: string, tally?: Tally): Promise<T[]> {
    const pages = z.array(z.array(z.unknown())).parse(await this.gh(['api', this.path(path), '--paginate', '--slurp']))
    return validItems(item, pages.flat(), tally)
  }
  private path(path: string): string {
    if (outside(path)) throw new Error('GitHub calls are restricted to the configured repository')
    return path ? `repos/${this.repository}/${path}` : `repos/${this.repository}`
  }
  /** Runs the agent's glab for the bound repository's GitLab server and parses its JSON output; callers should prefer `gitlab`, which is restricted to the configured project. */
  async glab<T>(args: string[]): Promise<T> { return JSON.parse(await this.run(this.gitlabAccount().cli, args)) as T }
  /**
   * Calls the GitLab API on a path within the configured project (`''` names the project), validating JSON output when a
   * schema is provided or returning raw CLI output (such as a raw file) when omitted. The repository's connection selects
   * its GitLab server, glab and host; a companion on another GitLab server uses that server's credentials.
   * @throws CliError with GitLab's HTTP status as `code` on failure.
   */
  async gitlab<T>(schema: z.ZodType<T>, path: string, ...flags: string[]): Promise<T>
  async gitlab(path: string, ...flags: string[]): Promise<string>
  async gitlab<T>(schema: z.ZodType<T> | string, ...rest: string[]): Promise<T | string> {
    if (typeof schema === 'string') return this.run(this.gitlabAccount().cli, this.gitlabApi(schema, rest))
    const [path = '', ...flags] = rest
    return schema.parse(await this.glab(this.gitlabApi(path, flags)))
  }
  /** Fetches all pages of a GitLab API list within the configured project, skipping items that fail schema validation. */
  async gitlabPages<T>(item: z.ZodType<T>, path: string, tally?: Tally): Promise<T[]> {
    const output = await this.run(this.gitlabAccount().cli, this.gitlabApi(path, ['--paginate', '--output', 'ndjson']))
    return validItems(item, output.split('\n').filter(line => line.trim()).map(line => JSON.parse(line) as unknown), tally)
  }
  /** The GitLab account of the repository this instance is bound to: the primary server or its own additional server. */
  private gitlabAccount() { return gitlabForRepo(this.deployment, this.repo) }
  private gitlabApi(path: string, flags: readonly string[]): string[] {
    if (outside(path)) throw new Error('GitLab calls are restricted to the configured project')
    const { host } = this.gitlabAccount()
    const { projectId } = this.repo
    if (projectId === undefined) throw new Error(`Repository ${this.repo.id} has no GitLab project id`)
    return ['api', '--hostname', host, path ? `projects/${projectId}/${path}` : `projects/${projectId}`, ...flags]
  }
  /**
   * Calls the Gerrit REST API on a path relative to `/a/` using the deployment's Gerrit credential, validating JSON output
   * when a schema is provided. Callers build project- or change-scoped paths themselves; absolute paths and `..` are refused.
   * @throws CliError with Gerrit's HTTP status as `code` on failure.
   */
  async gerrit<T>(schema: z.ZodType<T>, method: string, path: string, body?: unknown): Promise<T> {
    if (outside(path)) throw new Error('Gerrit calls are restricted to configured projects and changes')
    return gerritRequest(gerritOf(this.deployment), { method, path, body, signal: this.signal }).then(raw => schema.parse(raw))
  }
  /**
   * Runs the Feishu bot's `lark-cli` and returns the JSON `data` payload.
   * @throws CliError with Feishu's error code on failure (rewriting 232011 when the bot is not in the chat).
   */
  async lark<T>(args: string[], cwd?: string): Promise<T> {
    const bot = this.deployment.feishu
    if (!bot) throw new Error('The Feishu Source has no working bot CLI')
    const output = await this.run(bot.cli, [...args, '--as', 'bot', '--format', 'json'], cwd)
      .catch((error: unknown) => { throw membership(error) })
    const result = JSON.parse(output) as { ok: boolean; data: T; error?: { code?: number; message?: string } }
    const code = result.error?.code
    if (!result.ok) throw membership(new CliError(`${result.error?.message ?? 'Feishu command failed'}${code ? ` (${code})` : ''}`, code))
    return result.data
  }
  /**
   * Runs the host's `meegle` under its own profile and parses its JSON output.
   * @throws MeegoError naming the server's error (such as `WorkItemNotFound`), or `signedOut` when the profile has no login.
   */
  async meegle<T>(args: string[]): Promise<T> {
    const meego = this.deployment.meego
    if (!meego) throw new MeegoError('The Meego Source has no meegle', 'unset')
    const output = await this.run(meego.cli, ['--profile', meego.profile, ...args]).catch((error: unknown) => { throw meegoError(error) })
    return JSON.parse(output) as T
  }
  /** Runs `git` on PATH using the agent's isolated git environment and credential helper. */
  async git(args: string[], cwd: string): Promise<string> { return this.run('git', args, cwd) }
}
