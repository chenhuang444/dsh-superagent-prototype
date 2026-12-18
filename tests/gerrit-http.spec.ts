import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CliError } from '../src/infra/commands.ts'
import { gerritAfter, gerritCredential, gerritPath, gerritRequest, gerritStatus, gerritTimeMs, parseGerritTime, parseNetrc, setGerritTransport,
  type GerritTransportRequest, type GerritTransportResponse } from '../src/forge/gerrit-http.ts'
import { testGerrit } from './fixtures/gerrit.ts'

let dir: string
let credentialFile: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'gerrit-http-'))
  credentialFile = join(dir, 'netrc')
  writeFileSync(credentialFile, 'machine gerrit.example.com login agent-bot password s3cret\n', { mode: 0o600 })
})
afterEach(() => { setGerritTransport(undefined); rmSync(dir, { recursive: true, force: true }) })
const account = () => testGerrit({ credentialFile })
/** Replaces the transport and records every request it receives. */
function fake(answer: (request: GerritTransportRequest) => Promise<GerritTransportResponse> | GerritTransportResponse) {
  const seen: GerritTransportRequest[] = []
  setGerritTransport(async request => { seen.push(request); return await answer(request) })
  return seen
}
const ok = (value: unknown): GerritTransportResponse => ({ status: 200, statusText: 'OK', text: `)]}'\n${JSON.stringify(value)}` })

describe('netrc credentials', () => {
  it('reads the entry of the configured host, with or without its port, and falls back to default', () => {
    const text = ['# comment', 'machine other.example login x password y', 'machine gerrit.example.com login alice password p@ss',
      'default login fallback password fb', '  machine "gerrit.example.com:8443" login port-user password port-pass'].join('\n')
    expect(parseNetrc(text, 'gerrit.example.com')).toEqual({ login: 'alice', password: 'p@ss' })
    expect(parseNetrc(text, 'gerrit.example.com:8443')).toEqual({ login: 'port-user', password: 'port-pass' })
    // A URL-style host with a port matches by host name too.
    expect(parseNetrc('machine gerrit.example.com login u password p\n', 'gerrit.example.com:8443')).toEqual({ login: 'u', password: 'p' })
    expect(parseNetrc('machine other.example login x password y\ndefault login fallback password fb\n', 'gerrit.example.com')).toEqual({ login: 'fallback', password: 'fb' })
    expect(parseNetrc('machine gerrit.example.com login only\n', 'gerrit.example.com')).toBeUndefined()
    expect(parseNetrc('machine other.example login x password y\n', 'gerrit.example.com')).toBeUndefined()
    expect(parseNetrc('', 'gerrit.example.com')).toBeUndefined()
  })
  it('reads the credential file on every request and never echoes the secret in an error', async () => {
    const seen = fake(() => ok({}))
    expect(await gerritRequest(account(), { path: 'accounts/self/detail' })).toEqual({})
    expect(seen[0]).toMatchObject({ login: 'agent-bot', password: 's3cret', method: 'GET', body: undefined })
    writeFileSync(credentialFile, 'machine gerrit.example.com login agent-bot password rotated\n', { mode: 0o600 })
    await gerritRequest(account(), { path: 'accounts/self/detail' })
    expect(seen[1]!.password).toBe('rotated')
    writeFileSync(credentialFile, 'machine other.example login x password y\n', { mode: 0o600 })
    await expect(gerritCredential(account())).rejects.toThrow(/no netrc entry for gerrit.example.com/)
    await expect(gerritRequest(account(), { path: 'accounts/self/detail' })).rejects.toThrow(/no netrc entry/)
    rmSync(credentialFile)
    await expect(gerritRequest(account(), { path: 'accounts/self/detail' })).rejects.toThrow(/cannot be read/)
    expect(seen).toHaveLength(2)
  })
})

describe('path safety', () => {
  it('accepts API paths relative to /a/ and refuses absolute, foreign or escaping paths', () => {
    expect(gerritPath('changes/acme%2Fwidgets~12?o=MESSAGES')).toBe('changes/acme%2Fwidgets~12?o=MESSAGES')
    expect(gerritPath('projects/acme%2Fwidgets/HEAD')).toBe('projects/acme%2Fwidgets/HEAD')
    expect(gerritPath('plugins/gitiles/acme/widgets/+/refs/heads/main?format=JSON')).toContain('plugins/gitiles')
    for (const path of ['', '/a/accounts/self', 'https://evil.example/x', '//evil.example/x', 'changes/../accounts', 'changes/./x', 'changes/%2E%2E/x'.replace('%2E%2E', '..'), 'a\\b']) {
      expect(() => gerritPath(path), path).toThrow('restricted to configured projects and changes')
    }
  })
})

describe('gerritRequest', () => {
  it('calls <url>/a/<path> with the netrc credential, strips the JSON envelope and parses the body', async () => {
    const seen = fake(() => ({ status: 200, statusText: 'OK', text: `)]}'\n{"_account_id":1000096,"username":"agent-bot"}\n` }))
    expect(await gerritRequest(account(), { path: 'accounts/self/detail' })).toEqual({ _account_id: 1000096, username: 'agent-bot' })
    expect(seen[0]!.url.toString()).toBe('https://gerrit.example.com/a/accounts/self/detail')
    expect(seen[0]!.path).toBe('accounts/self/detail')
    expect(seen[0]!.method).toBe('GET')
    expect(seen[0]!.ca).toBeUndefined()
  })
  it('sends a JSON body for writes, carries the configured CA, and returns undefined for an empty answer', async () => {
    const seen = fake(request => request.method === 'POST' ? { status: 204, statusText: 'No Content', text: '' } : ok([]))
    const caFile = join(dir, 'ca.pem')
    writeFileSync(caFile, '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n')
    expect(await gerritRequest(account(), { method: 'POST', path: 'changes/acme%2Fwidgets~12/revisions/current/review', body: { message: 'hi', tag: 'dsh-superagent:1' } })).toBeUndefined()
    expect(seen[0]).toMatchObject({ method: 'POST', body: '{"message":"hi","tag":"dsh-superagent:1"}' })
    expect(await gerritRequest({ ...account(), caFile }, { path: 'changes/?q=project%3Aacme%2Fwidgets' })).toEqual([])
    expect(seen[1]!.ca).toBe(caFile)
    expect(seen[1]!.url.toString()).toBe('https://gerrit.example.com/a/changes/?q=project%3Aacme%2Fwidgets')
  })
  it('throws CliError with the HTTP status as code, naming the status and response detail but never the secret', async () => {
    fake(() => ({ status: 401, statusText: 'Unauthorized', text: `)]}'\n{"message":"Invalid credentials for s3cret"}` }))
    const error = await gerritRequest(account(), { path: 'accounts/self/detail' }).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(CliError)
    expect(error).toMatchObject({ code: 401 })
    expect((error as Error).message).toBe('Gerrit GET accounts/self/detail failed: HTTP 401 Unauthorized Invalid credentials for [redacted]')
    expect((error as Error).message).not.toContain('s3cret')
    expect(gerritStatus(error, 401)).toBe(true)
    expect(gerritStatus(error, 404)).toBe(false)
    // A 404 body without JSON still reports the status; a GET with no detail keeps the bare line.
    fake(() => ({ status: 404, statusText: 'Not Found', text: '' }))
    await expect(gerritRequest(account(), { path: 'changes/acme%2Fwidgets~9' })).rejects.toMatchObject({ code: 404, message: 'Gerrit GET changes/acme%2Fwidgets~9 failed: HTTP 404 Not Found' })
  })
  it('throws CliError for invalid JSON and for transport failures, and lets a caller abort through', async () => {
    fake(() => ({ status: 200, statusText: 'OK', text: ")]}'\nnot json" }))
    await expect(gerritRequest(account(), { path: 'accounts/self/detail' })).rejects.toMatchObject({ message: 'Gerrit GET accounts/self/detail returned invalid JSON' })
    fake(() => { throw new Error('connect ECONNREFUSED 127.0.0.1:443') })
    const failure = await gerritRequest(account(), { path: 'accounts/self/detail' }).catch((caught: unknown) => caught)
    expect(failure).toBeInstanceOf(CliError)
    expect((failure as CliError).code).toBeUndefined()
    expect((failure as Error).message).toContain('failed: connect ECONNREFUSED 127.0.0.1:443')
    const controller = new AbortController()
    controller.abort()
    fake(request => {
      const error = new Error('This operation was aborted')
      error.name = 'AbortError'
      void request
      throw error
    })
    await expect(gerritRequest(account(), { path: 'accounts/self/detail', signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' })
  })
  it('uses node:https by default and turns a refused connection into a CliError without the secret', async () => {
    setGerritTransport(undefined)
    // Reserve a loopback port and close it, so the real transport is refused at once.
    const server = createServer()
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as { port: number }).port
    await new Promise<void>(resolve => server.close(() => resolve()))
    const local = join(dir, 'netrc-local')
    writeFileSync(local, 'machine 127.0.0.1 login agent-bot password s3cret\n', { mode: 0o600 })
    const error = await gerritRequest({ ...testGerrit({ url: `https://127.0.0.1:${port}`, host: `127.0.0.1:${port}`, credentialFile: local }) },
      { path: 'accounts/self/detail' }).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(CliError)
    expect((error as CliError).code).toBeUndefined()
    expect((error as Error).message).toMatch(/Gerrit GET accounts\/self\/detail failed: .*ECONNREFUSED/)
    expect((error as Error).message).not.toContain('s3cret')
  })
  it('refuses an unsafe path before reading the credential or contacting the server', async () => {
    const seen = fake(() => ok({}))
    rmSync(credentialFile)
    await expect(gerritRequest(account(), { path: '../accounts' })).rejects.toThrow('restricted to configured projects and changes')
    expect(seen).toEqual([])
  })
})

describe('time helpers', () => {
  it('writes Gerrit after bounds with an explicit UTC offset', () => {
    expect(gerritAfter('2026-09-10T00:00:00.000Z')).toBe('2026-09-10 00:00:00.000 +0000')
    expect(gerritAfter('2026-09-10T08:30:05.250+08:00')).toBe('2026-09-10 00:30:05.250 +0000')
    expect(() => gerritAfter('not a time')).toThrow('Invalid timestamp')
  })
  it('parses Gerrit timestamps without a zone as UTC and keeps ISO timestamps as ISO', () => {
    expect(parseGerritTime('2026-09-09 00:00:00.000000000')).toBe('2026-09-09T00:00:00.000Z')
    expect(parseGerritTime('2026-09-09 12:34:56.789123456')).toBe('2026-09-09T12:34:56.789Z')
    expect(parseGerritTime('2026-09-09T12:34:56Z')).toBe('2026-09-09T12:34:56.000Z')
    expect(parseGerritTime('2026-09-09T20:34:56+08:00')).toBe('2026-09-09T12:34:56.000Z')
    expect(parseGerritTime('nonsense')).toBeUndefined()
    expect(parseGerritTime('')).toBeUndefined()
    expect(gerritTimeMs('2026-09-09 00:00:00.000000000')).toBe(Date.UTC(2026, 8, 9))
    expect(Number.isNaN(gerritTimeMs('nonsense'))).toBe(true)
  })
})
