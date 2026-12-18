/**
 * Gerrit REST transport: netrc credentials, HTTPS with BasicAuth and an optional CA, Gerrit's `)]}'` response envelope,
 * path safety and Gerrit timestamp helpers. The credential file is read on every request and the secret never appears in
 * an error, a log line or a worker environment.
 */
import { readFile } from 'node:fs/promises'
import { request as httpsRequest } from 'node:https'
import type { GerritAccount } from '../deployment.ts'
import { CliError } from '../infra/commands.ts'

/** A Gerrit HTTP credential read from the netrc file; the secret stays in memory for the request only. */
export interface GerritCredential { login: string; password: string }

/** The timeout of one Gerrit request when the caller gives no signal of its own, or in addition to the caller's. */
const REQUEST_TIMEOUT_MS = 60_000
const MAX_DETAIL = 2000

/** Split netrc text into tokens, honoring `"quoted"` values and `#` comments at token starts. */
function netrcTokens(text: string): string[] {
  // `macdef` macros extend to the next blank line; Gerrit credentials never use them, so drop them before tokenizing.
  const stripped = text.replace(/^[ \t]*macdef\b[^\n]*\n(?:.*\n)*?\n/gm, '')
  const tokens: string[] = []
  let index = 0
  while (index < stripped.length) {
    const char = stripped[index]!
    if (/\s/.test(char)) { index += 1; continue }
    if (char === '#') { while (index < stripped.length && stripped[index] !== '\n') index += 1; continue }
    if (char === '"' || char === "'") {
      const quote = char
      let value = ''
      index += 1
      while (index < stripped.length && stripped[index] !== quote) {
        if (stripped[index] === '\\' && index + 1 < stripped.length) { value += stripped[index + 1]; index += 2; continue }
        value += stripped[index]; index += 1
      }
      index += 1
      tokens.push(value)
      continue
    }
    let value = ''
    while (index < stripped.length && !/\s/.test(stripped[index]!)) { value += stripped[index]; index += 1 }
    tokens.push(value)
  }
  return tokens
}

/**
 * Parses a netrc file and returns the credential of `host` (`host[:port]` as in the server URL, or just the host name):
 * the entry of `machine <host>` (matched with or without the port, ignoring case), else the `default` entry.
 * @returns the login and secret, or undefined when no entry names the host or it lacks a login or secret.
 */
export function parseNetrc(text: string, host: string): GerritCredential | undefined {
  const hostname = host.replace(/:\d+$/, '')
  const tokens = netrcTokens(text)
  const entries: { machine?: string; login?: string; password?: string }[] = []
  let current: (typeof entries)[number] | undefined
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!
    if (token === 'machine') { current = { machine: tokens[index + 1] ?? '' }; entries.push(current); index += 1 }
    else if (token === 'default') { current = {}; entries.push(current) }
    else if (token === 'login') { if (current) { current.login = tokens[index + 1] ?? ''; index += 1 } }
    else if (token === 'password') { if (current) { current.password = tokens[index + 1] ?? ''; index += 1 } }
    else if (token === 'account') { index += 1 }
    // Other tokens (`port`, unknown keywords) carry no HTTP credential; skip them.
  }
  const lower = (name: string): string => name.toLowerCase()
  // An exact host match wins over a host-name-only match, which wins over `default`; an incomplete entry falls through.
  const candidates = [
    entries.filter(entry => entry.machine !== undefined && lower(entry.machine) === lower(host)),
    entries.filter(entry => entry.machine !== undefined && lower(entry.machine) === lower(hostname)),
    entries.filter(entry => entry.machine === undefined),
  ]
  for (const group of candidates) {
    const found = group.find(entry => entry.login && entry.password)
    if (found) return { login: found.login!, password: found.password! }
  }
  return undefined
}

/**
 * Reads the netrc credential file of `account` and returns the credential for its host. Reads the file on every call so a
 * rotated HTTP password or auth token takes effect without a restart; errors never echo the file's contents.
 */
export async function gerritCredential(account: Pick<GerritAccount, 'credentialFile' | 'host' | 'url'>): Promise<GerritCredential> {
  const host = account.host || new URL(account.url).host
  let text: string
  try { text = await readFile(account.credentialFile, 'utf8') }
  catch { throw new CliError(`The Gerrit credential file ${account.credentialFile} cannot be read`) }
  const credential = parseNetrc(text, host)
  if (!credential) throw new CliError(`The Gerrit credential file ${account.credentialFile} has no netrc entry for ${host} with a login and password`)
  return credential
}

/**
 * True when a Gerrit API path leaves the configured server: absolute, carrying a scheme or host, or containing a `.` or
 * `..` segment. Callers build paths relative to `/a/` (such as `changes/<project>~<n>`), which `gerritRequest` prefixes.
 */
export function gerritPath(path: string): string {
  if (!path || /^\/|^[a-z][a-z0-9+.-]*:|\/\//i.test(path) || /(^|\/)\.\.?(\/|\?|$)/.test(path) || path.includes('\\')) {
    throw new Error('Gerrit calls are restricted to configured projects and changes')
  }
  return path
}

/** One Gerrit request, as callers describe it: the method (GET by default), the `/a/`-relative path, an optional JSON body and signal. */
export interface GerritRequestOptions { method?: string; path: string; body?: unknown; signal?: AbortSignal }
/** What the transport is asked to send; `login` and `password` come from the netrc credential of the request. */
export interface GerritTransportRequest {
  url: URL; method: string; path: string; login: string; password: string
  body?: string | undefined; ca?: string | undefined; signal?: AbortSignal | undefined
}
/** What the transport answers: the HTTP status, its reason phrase and the response body text. */
export interface GerritTransportResponse { status: number; statusText?: string; text: string }
/** Sends one HTTPS request; replaceable in tests through `setGerritTransport`. */
export type GerritTransport = (request: GerritTransportRequest) => Promise<GerritTransportResponse>

/** The real transport: node:https with BasicAuth, JSON headers and the account's optional CA certificate. */
const httpsTransport: GerritTransport = async ({ url, method, login, password, body, ca, signal }) => {
  const caText = ca ? await readFile(ca, 'utf8') : undefined
  return await new Promise<GerritTransportResponse>((resolve, reject) => {
    const headers: Record<string, string> = {
      Authorization: `Basic ${Buffer.from(`${login}:${password}`, 'utf8').toString('base64')}`,
      Accept: 'application/json',
    }
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json; charset=UTF-8'
      headers['Content-Length'] = String(Buffer.byteLength(body))
    }
    const request = httpsRequest(url, { method, headers, ...(caText ? { ca: caText } : {}), ...(signal ? { signal } : {}) }, response => {
      const chunks: Buffer[] = []
      response.on('data', (chunk: Buffer) => { chunks.push(chunk) })
      response.on('end', () => { resolve({ status: response.statusCode ?? 0, statusText: response.statusMessage ?? '', text: Buffer.concat(chunks).toString('utf8') }) })
      response.on('error', reject)
    })
    request.on('error', reject)
    if (body !== undefined) request.write(body)
    request.end()
  })
}

let transport: GerritTransport = httpsTransport
/**
 * Replaces the transport `gerritRequest` sends through, for tests that fake a Gerrit server without a live one; `undefined`
 * restores node:https.
 */
export function setGerritTransport(next?: GerritTransport): void { transport = next ?? httpsTransport }

const reason = (error: unknown): string => error instanceof Error ? error.message : String(error)
/** Removes the secret from any diagnostic text before it reaches an error message. */
const redact = (text: string, secret: string): string => secret ? text.split(secret).join('[redacted]') : text
/** The detail of a failed Gerrit answer: its JSON `message` or trimmed body, bounded and with the secret removed. */
function detail(text: string, secret: string): string {
  // Gerrit wraps JSON errors in the same `)]}'` envelope as successful answers.
  let message = text.replace(/^\)\]\}'\s*/, '').trim()
  try {
    const parsed = JSON.parse(message) as unknown
    if (parsed && typeof parsed === 'object') {
      const record = parsed as Record<string, unknown>
      const value = record.message ?? record.error ?? (Array.isArray(record.errors) ? record.errors.map(item => (item as { message?: string })?.message ?? String(item)).join('; ') : undefined)
      if (typeof value === 'string' && value) message = value
    }
  } catch { /* Plain text or HTML diagnostics are kept as they are. */ }
  return redact(message.replace(/\s+/g, ' '), secret).slice(0, MAX_DETAIL)
}

/**
 * Calls the Gerrit REST API for `account` on `/a/<path>` and returns the parsed JSON body (`undefined` for an empty answer).
 * A non-2xx answer throws `CliError` with the HTTP status as `code`; transport failures throw `CliError` with the reason but
 * never the credential. The credential file is read for each request.
 * @throws CliError on HTTP or transport failure; `Error` for an unsafe path.
 */
export async function gerritRequest<T = unknown>(account: GerritAccount, request: GerritRequestOptions): Promise<T> {
  const path = gerritPath(request.path)
  const method = (request.method ?? 'GET').toUpperCase()
  const credential = await gerritCredential(account)
  const body = request.body === undefined ? undefined : JSON.stringify(request.body)
  const url = new URL(`/a/${path}`, account.url)
  // The caller's signal stops the request; when it has none, a timeout keeps setup and polling from hanging forever.
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  const signal = request.signal ? AbortSignal.any([request.signal, timeout]) : timeout
  let response: GerritTransportResponse
  try {
    response = await transport({ url, path, method, login: credential.login, password: credential.password, body, ca: account.caFile, signal })
  } catch (error) {
    if (request.signal?.aborted) throw error
    const message = redact(reason(error), credential.password)
    throw new CliError(`Gerrit ${method} ${path} failed: ${signal.aborted ? 'timed out' : message}`)
  }
  if (response.status < 200 || response.status >= 300) {
    const text = detail(response.text, credential.password)
    const status = `${response.status}${response.statusText ? ` ${response.statusText}` : ''}`
    throw new CliError(`Gerrit ${method} ${path} failed: HTTP ${status}${text ? ` ${text}` : ''}`, response.status)
  }
  // Gerrit prefixes JSON responses with `)]}'` on its own line so old browsers never execute them as JavaScript.
  const text = response.text.replace(/^\)\]\}'\s*/, '').trim()
  if (!text) return undefined as T
  try { return JSON.parse(text) as T }
  catch { throw new CliError(`Gerrit ${method} ${path} returned invalid JSON`) }
}

/** True when `error` is a CliError carrying the HTTP status `status`. */
export const gerritStatus = (error: unknown, status: number): boolean => error instanceof CliError && error.code === status

const GERRIT_TIME = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?$/
/**
 * Parses a Gerrit timestamp into ISO 8601 UTC (`YYYY-MM-DDTHH:MM:SS.mmmZ`). Gerrit REST timestamps carry no zone and are UTC
 * (`2026-09-10 00:00:00.000000000`); ISO 8601 strings with a zone are accepted too. Returns undefined for anything else.
 */
export function parseGerritTime(value: string | null | undefined): string | undefined {
  if (!value) return undefined
  const match = GERRIT_TIME.exec(value.trim())
  if (match) {
    const [, year, month, day, hour, minute, second, fraction = ''] = match
    const millis = Number((fraction + '000').slice(0, 3))
    const time = Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second), millis)
    return Number.isFinite(time) ? new Date(time).toISOString() : undefined
  }
  const time = Date.parse(value)
  return Number.isFinite(time) ? new Date(time).toISOString() : undefined
}

/** Gerrit timestamps in milliseconds since the epoch, or NaN when unparsable. */
export const gerritTimeMs = (value: string | null | undefined): number => {
  const iso = parseGerritTime(value)
  return iso === undefined ? Number.NaN : Date.parse(iso)
}

/**
 * The `after:` bound of a Gerrit change query for an ISO timestamp: `YYYY-MM-DD HH:MM:SS.mmm +0000`, Gerrit's timestamp
 * syntax with an explicit UTC offset so the server never reads the bound in its own local zone.
 */
export function gerritAfter(iso: string): string {
  const time = Date.parse(iso)
  if (!Number.isFinite(time)) throw new Error(`Invalid timestamp ${JSON.stringify(iso)}`)
  const at = new Date(time)
  const pad = (value: number, width = 2): string => String(value).padStart(width, '0')
  return `${at.getUTCFullYear()}-${pad(at.getUTCMonth() + 1)}-${pad(at.getUTCDate())} ${pad(at.getUTCHours())}:${pad(at.getUTCMinutes())}:${pad(at.getUTCSeconds())}.${pad(at.getUTCMilliseconds(), 3)} +0000`
}
