// Stand-ins for every service the CLI talks to, so a mocked run is fast, offline and deterministic:
// the public Management API, the OAuth issuer (with a browser-free authorize step), the LLM gateway
// (a scripted agent that writes one file), and a skills checkout. Wire shapes mirror the CLI's own
// test fakes (fingerprint-cli/test/helpers/harness.js).
import { createServer } from 'node:http'
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const listen = (server) =>
  new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)))
const close = (server) => () => new Promise((r) => server.close(r))

function jsonServer(handle) {
  return createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      const url = new URL(req.url, 'http://x')
      const send = (status, data, headers = {}) => {
        res.writeHead(status, { 'content-type': 'application/json', ...headers })
        res.end(data === undefined ? '' : JSON.stringify(data))
      }
      handle({ method: req.method, path: url.pathname, query: url.searchParams, body, headers: req.headers, send, res })
    })
  })
}

export const jwt = (claims) => `header.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.signature`
const now = () => Math.floor(Date.now() / 1000)
// Subject format the CLI reads at login: serverApiKey-managementApiKey-region.
export const SUBJECT = 'srv_1-mgmt_key_1-us'
export const liveJwt = () => jwt({ sub: SUBJECT, 'urn:fingerprint:sub_id': 'sub_1', exp: now() + 3600 })
export const expiredJwt = () => jwt({ sub: SUBJECT, 'urn:fingerprint:sub_id': 'sub_1', exp: now() - 60 })

// `subdomains: metrics.example.com=pending, app.example.com=active` in a spec header seeds the store.
// IDs are certv2_1, certv2_2, … in that order; timestamps are fixed so the output is the same every run.
const SUBDOMAIN_STATUSES = ['pending', 'active', 'timed_out', 'failed', 'expired']
function makeSubdomain(n, hostname, status = 'pending') {
  const routing = status === 'active' ? 'validated' : status === 'failed' ? 'failed' : 'pending_validation'
  return {
    id: `certv2_${n}`, subdomain: hostname, status, created_at: '2026-09-15T12:00:00.000Z', updated_at: '2026-09-15T12:01:00.000Z', webhook_url: null,
    dns_records: {
      verification: { type: 'CNAME', host: `_acme-challenge.${hostname}`, value: 'validation.fpjs.io', status: status === 'active' ? 'validated' : routing },
      routing: [{ type: 'A', host: hostname, value: '1.2.3.4', status: routing }, { type: 'A', host: hostname, value: '5.6.7.8', status: routing }],
      caa: { type: 'CAA', host: hostname, value: '0 issue "pki.goog"', status: routing },
    },
  }
}
export function parseSubdomains(header = '') {
  return header.split(',').map((t) => t.trim()).filter(Boolean).map((t, i) => {
    const [hostname, status = 'pending'] = t.split('=').map((x) => x.trim())
    if (!SUBDOMAIN_STATUSES.includes(status)) throw new Error(`subdomains: "${t}" — status must be one of ${SUBDOMAIN_STATUSES.join(', ')}`)
    return makeSubdomain(i + 1, hostname, status)
  })
}

export async function startManagementApi({ subdomains = [] } = {}) {
  const events = []
  const requests = []
  const store = [...subdomains]
  let created = store.length
  const listItem = ({ id, subdomain, status, created_at, updated_at }) => ({ id, subdomain, status, created_at, updated_at })
  const server = jsonServer(({ method, path, body, send }) => {
    const ok = (data) => send(200, { data })
    const notFound = () => send(404, { error: { code: 'general.not-found', message: 'not found' } })
    const route = `${method} ${path}`
    if (path.startsWith('/analytics/')) {
      try { events.push(JSON.parse(body)) } catch {}
      return send(202)
    }
    let json
    try { json = body ? JSON.parse(body) : undefined } catch {}
    requests.push({ method, path, ...(json === undefined ? {} : { body: json }) })
    if (route === 'GET /api-keys') return ok([{ id: 'key_pub', type: 'public', status: 'enabled', token: 'pub_123' }])
    if (route === 'POST /api-keys') return ok({ id: 'key_sec', type: 'secret', status: 'enabled', token: 'sec_456' })
    if (route === 'GET /subdomains') return ok(store.map(listItem))
    if (route === 'POST /subdomains') {
      const sub = makeSubdomain(++created, json?.subdomain, 'pending')
      store.push(sub)
      return send(201, { data: { ...sub, webhook_secret: null } })
    }
    const m = path.match(/^\/subdomains\/([^/]+)(\/verify)?$/)
    if (m) {
      const i = store.findIndex((x) => x.id === decodeURIComponent(m[1]))
      if (i < 0) return notFound()
      if (method === 'GET' && !m[2]) return ok(store[i])
      if (method === 'POST' && m[2]) return ok(store[i])
      if (method === 'DELETE' && !m[2]) { store.splice(i, 1); res204(send); return }
    }
    send(404, { error: { message: `no route: ${route}` } })
  })
  return { url: await listen(server), events: () => events, requests: () => requests, close: close(server) }
}
const res204 = (send) => send(204)

// OAuth issuer: discovery, an /authorize that "signs in" instantly by redirecting back to the CLI's
// loopback, and the token endpoint for both the code exchange and refresh (rotating the refresh token).
export async function startAuthServer() {
  const grants = []
  let base = ''
  const server = jsonServer(({ path, query, body, send }) => {
    if (path === '/.well-known/oauth-authorization-server') {
      return send(200, { authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token` })
    }
    if (path === '/authorize') {
      const to = new URL(query.get('redirect_uri'))
      to.searchParams.set('code', 'code_1')
      to.searchParams.set('state', query.get('state') ?? '')
      return send(302, undefined, { location: to.toString() })
    }
    if (path === '/token') {
      const params = Object.fromEntries(new URLSearchParams(body))
      grants.push(params)
      if (params.refresh_token === 'rt_dead') return send(400, { error: 'invalid_grant' })
      const rotated = params.grant_type === 'refresh_token' ? 'rt_rotated' : 'rt_1'
      return send(200, {
        access_token: liveJwt(),
        refresh_token: rotated,
        id_token: jwt({ email: 'e2e@example.com' }),
        expires_in: 3600,
      })
    }
    send(404, { error: `no route: ${path}` })
  })
  base = await listen(server)
  return { url: base, grants: () => grants, close: close(server) }
}

// What the mocked agent writes: real import lines, so the wizard's "is this step done?" checks
// (which look for SDK imports in the code) see the same thing they would after a real run.
const AGENT_FILE = `// Fingerprint integration (mocked agent)
import '@fingerprint/react'
import '@fingerprint/node-sdk'
`

// A gateway speaking Anthropic's streaming protocol, scripted to make the agent Write one file and
// then finish with a one-line summary. Each agent session (a conversation that starts without a
// tool result) writes the next target in `writeTargets`; the last one repeats.
export async function startGateway(writeTargets, writeContent = AGENT_FILE) {
  const bodies = []
  let session = -1
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      if (!req.url.startsWith('/v1/messages')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        return res.end('{}')
      }
      bodies.push(body)
      const wrote = body.includes('tool_result')
      if (!wrote) session++
      const writeTarget = writeTargets[Math.min(session, writeTargets.length - 1)]
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const ev = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
      ev('message_start', { message: { id: 'm', type: 'message', role: 'assistant', model: 'x', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } })
      if (!wrote) {
        ev('content_block_start', { index: 0, content_block: { type: 'tool_use', id: 'toolu_1', name: 'Write', input: {} } })
        ev('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ file_path: writeTarget, content: writeContent }) } })
        ev('content_block_stop', { index: 0 })
        ev('message_delta', { delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 1 } })
      } else {
        ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
        ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'Integrated Fingerprint (mocked agent).' } })
        ev('content_block_stop', { index: 0 })
        ev('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } })
      }
      ev('message_stop', {})
      res.end()
    })
  })
  return { url: await listen(server), bodies: () => bodies, close: close(server) }
}

// Minimal skills checkout: every curated skill the detector can resolve, with no packages so the
// post-agent installer is a no-op (no registry access in mocked runs).
export function makeSkillsDir(dir) {
  const skills = {
    'fingerprint-react': 'frontend', 'fingerprint-vue': 'frontend', 'fingerprint-svelte': 'frontend',
    'fingerprint-angular': 'frontend', 'fingerprint-javascript': 'frontend',
    'fingerprint-node': 'backend', 'fingerprint-python': 'backend',
    'fingerprint-nextjs': 'fullstack', 'fingerprint-get-started': 'orchestrator',
  }
  for (const [id, role] of Object.entries(skills)) {
    const s = join(dir, 'skills', id)
    mkdirSync(s, { recursive: true })
    writeFileSync(join(s, 'SKILL.md'), `# ${id}\nMocked skill.\n`)
    writeFileSync(join(s, 'skill.json'), JSON.stringify({ id, role, packages: [] }))
  }
  // Use-case skills, so the setup question appears. A small slice of the real skills repo: same
  // ids, titles, groups and summaries, three groups, one use case that needs another skill.
  const protect = ['fingerprint-protect-action']
  const useCases = {
    'fingerprint-device-account-binding': [
      { id: 'account-takeover', title: 'Account Takeover', group: 'Protect your users', summary: 'Detect and block attackers from hijacking accounts.', requires: protect },
      { id: 'account-sharing', title: 'Account Sharing', group: 'Grow your revenue', summary: 'Stop multiple users accessing one paid account.', requires: protect },
    ],
    'fingerprint-protect-action': [
      { id: 'web-scraping', title: 'Web Scraping', group: 'Protect your platform', summary: 'Block automated scraping of site content or data.', requires: [] },
    ],
    'fingerprint-velocity-limits': [
      { id: 'credential-stuffing', title: 'Credential Stuffing', group: 'Protect your users', summary: 'Stop automated logins using stolen credentials.', requires: protect },
    ],
  }
  for (const [id, list] of Object.entries(useCases)) {
    const s = join(dir, 'skills', id)
    mkdirSync(s, { recursive: true })
    writeFileSync(join(s, 'SKILL.md'), `# ${id}\nMocked use-case skill.\n`)
    writeFileSync(join(s, 'skill.json'), JSON.stringify({ id, role: 'use-case', category: 'use-case', packages: [], useCases: list }))
  }
  return dir
}

// `open`/`xdg-open` that do nothing, put first on PATH so a mocked login never opens a real browser.
export function makeBrowserShim(dir) {
  mkdirSync(dir, { recursive: true })
  for (const name of ['open', 'xdg-open']) {
    writeFileSync(join(dir, name), '#!/bin/sh\nexit 0\n')
    chmodSync(join(dir, name), 0o755)
  }
  // A stand-in `claude`, so the "connect your coding agent" step finds the same thing on every
  // machine and a spec that says yes never registers anything in the real Claude Code. It logs
  // each call to claude-calls.log beside it.
  writeFileSync(join(dir, 'claude'), '#!/bin/sh\necho "$@" >> "$(dirname "$0")/claude-calls.log"\n[ "$1" = "--version" ] && echo "0.0.0 (e2e stand-in)"\nexit 0\n')
  chmodSync(join(dir, 'claude'), 0o755)
  return dir
}

// The auth state the CLI would have saved after a browser login, in one of the shapes a spec asks for.
export function seedAuth(home, kind, managementApiUrl) {
  if (kind === 'none') return
  const dir = join(home, '.config', 'fingerprint')
  mkdirSync(dir, { recursive: true })
  const state = {
    accessToken: kind === 'live' ? liveJwt() : expiredJwt(),
    ...(kind === 'expired-no-refresh' ? {} : { refreshToken: 'rt_1' }),
    serverApiKey: 'srv_1',
    managementApiKey: 'mgmt_key_1',
    workspaceId: 'sub_1',
    region: 'us',
    email: 'e2e@example.com',
    managementApiUrl,
  }
  writeFileSync(join(dir, 'auth.json'), JSON.stringify(state, null, 2))
}

// Follows the authorize link the CLI printed, the way a browser would: the fake issuer redirects to
// the CLI's loopback, which completes the login.
export async function clickAuthorizeLink(url) {
  const res = await fetch(url, { redirect: 'manual' })
  const location = res.headers.get('location')
  if (location) await fetch(location).catch(() => {})
}
