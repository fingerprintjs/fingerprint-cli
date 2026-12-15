// The CLI's surface, read from the CLI itself, and how much of it the specs reach.
//
// Nothing here is a hand-kept list: commands and flags come from walking `--help`, prompts and error
// codes from the CLI source. So a flag, question or failure added to the CLI shows up as an uncovered
// cell the next time `e2e coverage` runs, until a spec reaches it or coverage/waivers.txt says why not.
//
// A cell is one thing a user can meet:
//   cmd    fingerprint subdomains create           the command, run at all
//   flag   fingerprint integrate --analyze         the command with that flag
//   auth   fingerprint keys @expired               the command started in that session state
//   prompt src/commands/keys.ts Which API key…     a question the CLI asks
//   error  login_timeout                           a failure the CLI reports under that code
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { parse } from './spec.mjs'

export const AUTH_STATES = ['none', 'live', 'expired', 'expired-no-refresh']

// ── the surface ──────────────────────────────────────────────────────────────────────────────────

function help(cliPath, path) {
  const res = spawnSync(process.execPath, [cliPath, ...path, '--help'], { encoding: 'utf8', env: { ...process.env, NO_COLOR: '1', COLUMNS: '200' } })
  return `${res.stdout}${res.stderr}`
}

// Commander's help: a section header at column 0, entries indented by two spaces, wrapped
// descriptions indented further.
function parseHelp(text) {
  const out = { options: [], commands: [] }
  let section = null
  for (const line of text.split('\n')) {
    const head = line.match(/^(\w[\w ]*):$/)
    if (head) { section = head[1]; continue }
    const entry = line.match(/^ {2}(\S.*?)(?: {2,}(.*))?$/)
    if (!entry) continue
    if (section === 'Options') {
      const m = entry[1].match(/^(?:(-\w), )?(--[\w-]+)(?: (<[^>]+>|\[[^\]]+\]))?$/)
      if (m) out.options.push({ short: m[1] ?? null, long: m[2], value: m[3] ?? null, desc: entry[2] ?? '' })
    } else if (section === 'Commands') {
      const name = entry[1].split(' ')[0]
      if (name !== 'help') out.commands.push(name)
    }
  }
  return out
}

function walkCommands(cliPath, path = []) {
  const { options, commands } = parseHelp(help(cliPath, path))
  // `--help` is commander's own on every command; it is pinned once, on the root.
  const own = options.filter((o) => path.length === 0 || o.long !== '--help')
  const node = { path, name: ['fingerprint', ...path].join(' '), options: own, group: commands.length > 0 && path.length > 0 }
  return [node, ...commands.flatMap((c) => walkCommands(cliPath, [...path, c]))]
}

const sourceFiles = (dir) => readdirSync(dir).flatMap((f) => {
  const p = join(dir, f)
  return statSync(p).isDirectory() ? sourceFiles(p) : p.endsWith('.ts') ? [p] : []
})
const lineOf = (text, index) => text.slice(0, index).split('\n').length

// `select({ message: '…' })`, `confirm({ message: `Delete ${x}?` })`: the question, with `${…}` as a
// wildcard. A message built from a variable has no literal to read and is listed as `dynamic`.
function promptsIn(file, text) {
  const out = []
  for (const call of text.matchAll(/\b(select|confirm|input|password|checkbox)(?:<[^>(]*>)?\(\s*\{/g)) {
    if (/^\s*(export\s+)?(async\s+)?function\b/.test(text.slice(text.lastIndexOf('\n', call.index) + 1, call.index))) continue
    const window = text.slice(call.index, call.index + 600)
    const msg = window.match(/message:\s*[^'"`]{0,80}?(['"`])((?:\\.|(?!\1).)*)\1/)
    out.push({ file, line: lineOf(text, call.index), kind: call[1], message: msg ? msg[2].replace(/\\(['"`])/g, '$1') : null })
  }
  return out
}

const messageRegex = (message) => new RegExp('^' + message.split(/\$\{[^}]*\}/).map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.+'))

export function readSurface(cli, cliRepo) {
  const commands = walkCommands(cli.path)
  const src = join(cliRepo, 'src')
  const prompts = []
  const errors = new Map()
  const env = new Map()
  if (existsSync(src)) {
    for (const p of sourceFiles(src)) {
      const text = readFileSync(p, 'utf8')
      const file = relative(cliRepo, p)
      prompts.push(...promptsIn(file, text))
      for (const m of text.matchAll(/\b(?:new CodedError|markFailure)\(\s*'([a-z_]+)'/g)) {
        if (!errors.has(m[1])) errors.set(m[1], [])
        errors.get(m[1]).push(`${file}:${lineOf(text, m.index)}`)
      }
      for (const m of text.matchAll(/process\.env\.([A-Z_]+)/g)) {
        if (!env.has(m[1])) env.set(m[1], [])
        env.get(m[1]).push(`${file}:${lineOf(text, m.index)}`)
      }
    }
  }
  return {
    commands,
    prompts,
    errors: [...errors].map(([code, at]) => ({ code, at })).sort((a, b) => a.code.localeCompare(b.code)),
    env: [...env].map(([name, at]) => ({ name, at })).sort((a, b) => a.name.localeCompare(b.name)),
  }
}

// ── cells ────────────────────────────────────────────────────────────────────────────────────────

export function cellsOf(surface) {
  const cells = []
  for (const c of surface.commands) {
    cells.push({ id: `cmd ${c.name}`, kind: 'cmd', command: c.name })
    for (const o of c.options) cells.push({ id: `flag ${c.name} ${o.long}`, kind: 'flag', command: c.name, flag: o.long })
    // A group (`subdomains`) only prints its help; the session state matters to what it contains.
    if (!c.group) for (const a of AUTH_STATES) cells.push({ id: `auth ${c.name} @${a}`, kind: 'auth', command: c.name, auth: a })
  }
  for (const p of surface.prompts) {
    // No line number in the id: it would turn every edit above a prompt into a "new" cell.
    const id = `prompt ${p.file} ${p.message ?? '(dynamic message)'}`
    cells.push({ id, kind: 'prompt', file: p.file, message: p.message, match: p.message ? messageRegex(p.message) : null })
  }
  for (const e of surface.errors) cells.push({ id: `error ${e.code}`, kind: 'error', code: e.code, at: e.at })
  return cells
}

// ── what the specs reach ─────────────────────────────────────────────────────────────────────────

// Which command a `$ fingerprint …` line runs, and the flags on it. Flags named before the command
// (`fingerprint --ci keys`) and flags the command does not declare belong to the root.
export function resolveInvocation(surface, args) {
  const byName = new Map(surface.commands.map((c) => [c.name, c]))
  const root = byName.get('fingerprint')
  const words = args.filter((a) => !a.startsWith('-'))
  let cmd = root
  for (const w of words) { const next = byName.get(`${cmd.name} ${w}`); if (!next) break; cmd = next }
  const flags = []
  for (const a of args.filter((x) => x.startsWith('-'))) {
    const name = a.split('=')[0]
    const owner = [cmd, root].find((c) => c.options.some((o) => o.long === name || o.short === name))
    if (owner) flags.push(`flag ${owner.name} ${owner.options.find((o) => o.long === name || o.short === name).long}`)
  }
  return { command: cmd.name, flags }
}

// The cells one spec reaches, from its text alone. The header's `auth:` is the state the first
// command starts in; later commands in the same spec start in whatever the earlier ones left.
export function reachOfSpec(surface, cells, text) {
  const { header, blocks } = parse(text)
  const reached = new Set()
  const prompts = cells.filter((c) => c.kind === 'prompt' && c.match)
  blocks.forEach((b, i) => {
    const inv = resolveInvocation(surface, b.args)
    reached.add(`cmd ${inv.command}`)
    inv.flags.forEach((f) => reached.add(f))
    if (i === 0) reached.add(`auth ${inv.command} @${header.mode === 'live' ? 'live' : header.auth ?? 'none'}`)
    for (const line of b.segments.flat()) {
      if (!line.startsWith('? ')) continue
      for (const p of prompts) if (p.match.test(line.slice(2))) reached.add(p.id)
    }
  })
  return reached
}

// Error codes cannot be read from a spec: they are what the CLI reported (to the fake analytics
// endpoint) while the spec ran. The newest passing run of each spec is the evidence.
export function errorEvidence(runsDir) {
  const latest = new Map()
  const walk = (dir, run) => {
    for (const f of readdirSync(dir)) {
      const p = join(dir, f)
      if (statSync(p).isDirectory()) walk(p, run)
      else if (f === 'result.json') { const r = JSON.parse(readFileSync(p, 'utf8')); if (Array.isArray(r.errorCodes)) latest.set(r.spec, { ...r, run }) }
    }
  }
  if (existsSync(runsDir)) for (const run of readdirSync(runsDir).sort()) { const p = join(runsDir, run); if (statSync(p).isDirectory() && existsSync(join(p, 'run.json'))) walk(p, run) }
  const by = new Map()
  for (const r of latest.values()) if (r.ok) for (const code of r.errorCodes) { if (!by.has(code)) by.set(code, []); by.get(code).push(r.spec) }
  return { by, specs: latest.size, failing: [...latest.values()].filter((r) => !r.ok).map((r) => r.spec.replace(/^specs\//, '').replace(/\.cli$/, '')) }
}

// ── waivers ──────────────────────────────────────────────────────────────────────────────────────

// coverage/waivers.txt: `<cell id, * for any run of characters> :: <why no spec is needed>`.
export function readWaivers(file) {
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8').split('\n').map((l, i) => ({ l: l.trim(), n: i + 1 })).filter(({ l }) => l && !l.startsWith('#')).map(({ l, n }) => {
    const [pattern, reason] = l.split(/\s+::\s+/)
    if (!reason) throw new Error(`${file}:${n}: a waiver needs a reason — "<cell> :: <why>"`)
    return { pattern, reason, n, match: new RegExp('^' + pattern.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$') }
  })
}

// ── the feature map ──────────────────────────────────────────────────────────────────────────────

// Every command belongs to exactly one feature file (frontmatter `commands: fingerprint keys, …`).
export function readFeatures(dir) {
  if (!existsSync(dir)) return []
  return readdirSync(dir).filter((f) => f.endsWith('.md') && f !== 'README.md').sort().map((f) => {
    const fm = readFileSync(join(dir, f), 'utf8').match(/^---\n([\s\S]*?)\n---/)
    const line = fm?.[1].split('\n').find((l) => l.startsWith('commands:'))
    return { file: f, commands: line ? line.slice('commands:'.length).split(',').map((s) => s.trim()).filter(Boolean) : [] }
  })
}

export function coverage({ surface, specs, waivers, features, evidence }) {
  const cells = cellsOf(surface)
  const reach = new Map(cells.map((c) => [c.id, []]))
  for (const s of specs) for (const id of reachOfSpec(surface, cells, s.text)) reach.get(id)?.push(s.name)
  for (const [code, names] of evidence.by) reach.get(`error ${code}`)?.push(...names)
  const used = new Set()
  const rows = cells.map((c) => {
    const by = reach.get(c.id)
    const waiver = waivers.find((w) => w.match.test(c.id))
    if (waiver) used.add(waiver)
    return { ...c, by, waiver: by.length ? null : waiver ?? null, status: by.length ? 'covered' : waiver ? 'waived' : 'open', redundantWaiver: by.length && waiver ? waiver : null }
  })
  const names = new Set(surface.commands.map((c) => c.name))
  const owners = new Map()
  for (const f of features) for (const c of f.commands) { if (!owners.has(c)) owners.set(c, []); owners.get(c).push(f.file) }
  const problems = [
    ...waivers.filter((w) => !used.has(w)).map((w) => `waiver on line ${w.n} matches no cell: ${w.pattern}`),
    ...rows.filter((r) => r.redundantWaiver).map((r) => `waiver on line ${r.redundantWaiver.n} is no longer needed, a spec reaches: ${r.id}`),
    ...[...names].filter((n) => !owners.has(n)).map((n) => `no feature file lists the command: ${n}`),
    ...[...owners].filter(([, fs]) => fs.length > 1).map(([n, fs]) => `${n} is listed in more than one feature file: ${fs.join(', ')}`),
    ...[...owners].filter(([n]) => !names.has(n)).map(([n, fs]) => `${fs.join(', ')} lists a command the CLI no longer has: ${n}`),
  ]
  return { rows, problems, owners }
}
