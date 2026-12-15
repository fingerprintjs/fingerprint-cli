#!/usr/bin/env node
// Fingerprint CLI e2e: run spec files (expected terminal sessions) against a CLI build.
//
//   e2e run [spec|dir ...] [--ref <git-ref> | --cli <dist/index.js>] [--live] [--update] [--label <name>]
//           [--touching <node,…>]   only journeys that pass through these nodes (see `e2e journeys`)
//           [--changed [<git-ref>]] only journeys touched by the CLI files changed since <ref> (default main)
//   e2e journeys [spec|dir ...]                     the journey map: every node, and which journeys pass through it
//   e2e report runs/<run>                           rebuild that run's report.html from its saved journey data
//   e2e flow [runs/<run>] [--out flow.html]         the customer journey at a glance, from that run's real output (default: latest run)
//   e2e login [--env staging]                       one-time: sign the e2e account in (lives in .home/)
//   e2e record --out specs/<name>.cli [--repo stacks/<name>] [--backend stacks/<name>] [--auth live] [--live] -- <args>
//   e2e list
//   e2e surface [--json]                            everything a user can meet, read from the CLI: commands, flags, prompts, error codes
//   e2e coverage [--json] [--open]                  which of those the specs reach; exit 1 while a cell has neither a spec nor a waiver
//   e2e doctor                                      read-only: is this setup worth driving?
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { parse, serialize, ELLIPSIS } from './lib/spec.mjs'
import { diffLines, renderDiff, updatedLines } from './lib/match.mjs'
import { runCommand } from './lib/session.mjs'
import * as fakes from './lib/fakes.mjs'
import { CLI_REPO, E2E_HOME, ROOT, RUNS_DIR, SPECS_DIR, STACKS_REPO, prepareRepo, repoDiff, resolveCli } from './lib/env.mjs'
import { NODES, journeyOfRun, journeyOfSpec, nodesForFiles, renderJourney } from './lib/journey.mjs'
import { renderReport, standalone } from './lib/report.mjs'
import { renderFlow } from './lib/flow.mjs'
import { coverage as computeCoverage, errorEvidence, readFeatures, readSurface, readWaivers } from './lib/surface.mjs'

const argv = process.argv.slice(2)
// Flags that never take a value, so `--quiet specs/x.cli` keeps the path as a spec to run.
const BOOLEAN_FLAGS = new Set(['live', 'update', 'quiet', 'all', 'changed', 'json', 'open', 'help', 'dry-run', 'strict', 'update-baseline', 'accept-new'])
const flags = {}
const positional = []
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]
  if (a === '--') { positional.push(...argv.slice(i + 1)); break }
  if (a.startsWith('--')) {
    const name = a.slice(2)
    const next = argv[i + 1]
    if (!BOOLEAN_FLAGS.has(name) && next !== undefined && !next.startsWith('--')) { flags[name] = next; i++ } else flags[name] = true
  } else positional.push(a)
}
const command = positional.shift()

const stamp = () => new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '').replace('T', '-')

// The two sides of the CLI, by spec folder. Commands give the same output to everyone in the same
// state, so their specs match exactly. Onboarding (`fingerprint`, `integrate`) runs the Get Started
// skill against the repo as it is now, so its specs pin the CLI-owned lines and check the agent's
// work by the files it leaves behind.
const SIDES = { commands: 'commands · deterministic, output matched exactly', onboarding: 'onboarding · agentic, CLI-owned lines matched, agent edits checked by file' }
const sideOf = (name) => (name.startsWith('onboarding/') ? 'onboarding' : 'commands')
const rel = (p) => relative(ROOT, p)

function listSpecs(paths) {
  const out = []
  const walk = (p) => {
    if (statSync(p).isDirectory()) readdirSync(p).sort().forEach((f) => walk(join(p, f)))
    else if (p.endsWith('.cli')) out.push(p)
  }
  // A spec path is taken from where you stand, or from e2e/ (so `specs/commands/keys` works from the repo root).
  ;(paths.length ? paths : [SPECS_DIR]).forEach((p) => {
    const at = [resolve(p), join(ROOT, p)].find((c) => existsSync(c))
    if (!at) { console.error(`no spec at ${p} — see: node e2e/e2e.mjs list`); process.exit(2) }
    walk(at)
  })
  return out
}

// Everything a run needs from the outside world: in mocked mode, fakes started just for this spec
// (so specs never share state); in live mode, the e2e login and the real staging services.
async function setupEnvironment(header, runDir, repo, backend) {
  const base = { ...process.env, NO_COLOR: '1', CI: '', TERM: 'xterm-256color', COLUMNS: '200' }
  if (header.mode === 'live') {
    if (!existsSync(join(E2E_HOME, '.config/fingerprint/auth.json'))) {
      throw new Error(`no e2e login in ${rel(E2E_HOME)} — run: node e2e/e2e.mjs login`)
    }
    return { env: { ...base, HOME: E2E_HOME, FINGERPRINT_ENV: header.env ?? 'staging' }, home: E2E_HOME, close: async () => {}, onData: undefined }
  }
  const home = join(runDir, 'home')
  mkdirSync(home, { recursive: true })
  // `agent-writes: src/fp.js, $BACKEND/verify.mjs` — one file per agent session, relative to the repo.
  const targets = (header['agent-writes'] ?? 'fingerprint.js')
    .split(',')
    .map((t) => t.trim().replace(/^\$REPO\/?/, '').replace(/^\$BACKEND\/?/, `${backend ?? repo}/`))
    .map((t) => resolve(repo, t))
  const [api, auth, gw] = await Promise.all([fakes.startManagementApi({ subdomains: fakes.parseSubdomains(header.subdomains) }), fakes.startAuthServer(), fakes.startGateway(targets)])
  fakes.seedAuth(home, header.auth ?? 'none', api.url)
  const env = {
    ...base,
    HOME: home,
    PATH: `${fakes.makeBrowserShim(join(runDir, 'bin'))}:${process.env.PATH}`,
    FINGERPRINT_ENV: 'test',
    FINGERPRINT_MANAGEMENT_API_URL: api.url,
    FINGERPRINT_OAUTH_ISSUER: auth.url,
    FINGERPRINT_OAUTH_CLIENT_ID: 'client_test',
    FINGERPRINT_GATEWAY_URL: gw.url,
    FINGERPRINT_SKILLS_DIR: fakes.makeSkillsDir(join(runDir, 'skills')),
    FINGERPRINT_NO_BROWSER: '1',
  }
  // The "browser": when the CLI prints its sign-in link, follow it so the loopback completes.
  let seen = ''
  let clicked = false
  const onData = (d) => {
    if (clicked) return
    seen += d
    const m = seen.match(/http:\/\/127\.0\.0\.1:\d+\/authorize\?[^\s\x1b]+/)
    if (m) { clicked = true; fakes.clickAuthorizeLink(m[0]) }
  }
  return { env, home, onData, events: api.events, requests: api.requests, close: () => Promise.all([api.close(), auth.close(), gw.close()]) }
}

async function runSpec(file, cli, runRoot, opts) {
  const spec = parse(readFileSync(file, 'utf8'))
  const header = { mode: 'mocked', ...spec.header }
  const name = rel(file).replace(/^specs\//, '').replace(/\.cli$/, '')
  const runDir = join(runRoot, name)
  mkdirSync(runDir, { recursive: true })
  const repo = prepareRepo(header.repo, join(runDir, 'repo'))
  const backend = header.backend ? prepareRepo(header.backend, join(runDir, 'backend')) : undefined
  const world = await setupEnvironment(header, runDir, repo, backend)
  const vars = { REPO: repo, BACKEND: backend ?? '', HOME: world.home }
  // Paths differ per run; the spec speaks in placeholders.
  const normalize = (line) => {
    let s = line
    if (backend) s = s.replaceAll(backend, '$BACKEND')
    s = s.replaceAll(repo, '$REPO').replaceAll(world.home, '$HOME')
    if (repo.startsWith(world.home)) s = s.replaceAll(`~${repo.slice(world.home.length)}`, '$REPO')
    return s
  }
  const timeoutMs = Number(header.timeout ?? (header.mode === 'live' ? 30 * 60_000 : 90_000))

  const actualBlocks = []
  const reportBlocks = []
  const diffText = []
  let cost = 0
  const started = Date.now()
  try {
    for (const block of spec.blocks) {
      const rb = { args: block.args, exit: block.exit, actualExit: 0, inputs: [], segments: [], notes: [] }
      reportBlocks.push(rb)
      const res = await runCommand({
        cmd: process.execPath,
        args: [cli.path, ...block.args],
        cwd: repo,
        env: world.env,
        answers: block.inputs,
        vars,
        timeoutMs,
        onData: world.onData,
      })
      const frames = res.frames.map((f) => f.map(normalize))
      actualBlocks.push({ args: block.args, exit: res.exitCode, segments: frames, inputs: res.sent, raw: res.raw })
      diffText.push(`$ fingerprint ${block.args.join(' ')}`)
      const segs = Math.max(block.segments.length, frames.length)
      const updated = []
      for (let i = 0; i < segs; i++) {
        if (i > 0) diffText.push(`> ${block.inputs[i - 1] ?? res.sent[i - 1] ?? ''}`)
        const { cost: c, ops } = diffLines(block.segments[i] ?? [], frames[i] ?? [])
        cost += c
        diffText.push(renderDiff(ops))
        updated.push(updatedLines(ops))
        rb.segments.push(ops)
      }
      rb.inputs = Array.from({ length: Math.max(segs - 1, 0) }, (_, i) => block.inputs[i] ?? res.sent[i] ?? '')
      rb.actualExit = res.exitCode
      if (res.exitCode !== block.exit) {
        cost++
        diffText.push(`- # exit ${block.exit}`, `+ # exit ${res.exitCode}`)
      }
      if (res.timedOut) { cost++; rb.notes.push(`timed out after ${timeoutMs / 1000}s`) }
      if (res.unexpectedPrompt) { cost++; rb.notes.push('the CLI asked a question the spec has no "> keys" line for') }
      rb.notes.forEach((n) => diffText.push(`+ [e2e] ${n}`))
      block.updated = { segments: updated, inputs: res.sent, exit: res.exitCode }
      if (res.timedOut || res.unexpectedPrompt) break
    }
  } finally {
    await world.close()
  }
  const seconds = ((Date.now() - started) / 1000).toFixed(1)
  const journey = journeyOfRun(reportBlocks)

  writeFileSync(join(runDir, 'actual.cli'), serialize(spec.header, actualBlocks))
  actualBlocks.forEach((b, i) => writeFileSync(join(runDir, `raw-${i + 1}.log`), b.raw))
  writeFileSync(join(runDir, 'diff.txt'), diffText.join('\n') + '\n')
  const changes = repoDiff(repo)
  writeFileSync(join(runDir, 'repo.patch'), changes.patch)
  if (backend) writeFileSync(join(runDir, 'backend.patch'), repoDiff(backend).patch)
  const ok = cost === 0
  // What the CLI reported as the reason each failed command failed (mocked runs only: the fake
  // analytics endpoint is the witness). `e2e coverage` reads this as the proof an error path ran.
  const errorCodes = world.events ? [...new Set(world.events().map((e) => e.properties?.error_code).filter(Boolean))] : undefined
  const apiRequests = world.requests?.()
  const result = { spec: rel(file), ok, cost, seconds, cli: cli.label, errorCodes, apiRequests, journey: journey.map((n) => ({ id: n.id, ok: n.ok })), files: changes.stat.trim() }
  writeFileSync(join(runDir, 'result.json'), JSON.stringify(result, null, 2))
  writeFileSync(join(runDir, 'journey.json'), JSON.stringify({ name, ok, seconds, title: header.title ?? '', mode: header.mode, header, journey, blocks: reportBlocks }))

  if (opts.update && !ok) {
    for (const b of spec.blocks) if (b.updated) Object.assign(b, b.updated)
    writeFileSync(file, serialize(spec.header, spec.blocks))
  }
  return {
    name, ok, cost, seconds, runDir, journey, updated: opts.update && !ok,
    title: header.title ?? '', mode: header.mode, blocks: reportBlocks, diffText: diffText.join('\n'),
  }
}

// Which specs to run: the paths given, narrowed to journeys through `--touching` nodes and/or the
// nodes whose CLI source changed (`--changed [ref]`). Returns the files and a sentence saying why.
function selectSpecs(files) {
  let nodes = new Set()
  const why = []
  if (flags.touching) {
    const ids = String(flags.touching).split(',').map((s) => s.trim()).filter(Boolean)
    // A node stands for the CLI code behind it: `--touching login` also selects every node that the
    // same source files produce (the sign-in offer, the browser sign-in, whoami…).
    const extra = new Set()
    for (const id of ids) {
      const node = NODES.find((n) => n.id === id)
      if (!node) { console.error(`unknown node "${id}" — see: node e2e/e2e.mjs journeys`); process.exit(2) }
      nodes.add(id)
      for (const n of NODES) if (n.id !== id && !ids.includes(n.id) && n.src.some((p) => node.src.includes(p))) { nodes.add(n.id); extra.add(n.id) }
    }
    why.push(`touching ${ids.join(', ')}${extra.size ? ` (same CLI source: ${[...extra].join(', ')})` : ''}`)
  }
  if (flags.changed) {
    const ref = flags.changed === true ? 'main' : flags.changed
    const git = (...args) => execFileSync('git', args, { cwd: CLI_REPO, encoding: 'utf8' })
    const changed = (git('diff', '--name-only', ref, '--', 'src') + git('ls-files', '--others', '--exclude-standard', 'src'))
      .split('\n').map((s) => s.trim()).filter(Boolean)
    const hit = nodesForFiles(changed)
    if (hit.all) {
      why.push(`${changed.length} CLI file${changed.length === 1 ? '' : 's'} changed since ${ref}, including shared ones${hit.unmapped.length ? ` (${hit.unmapped.join(', ')} not mapped to a node)` : ''} → every journey`)
      return { files, why: why.join(' · ') }
    }
    if (!changed.length) { why.push(`nothing changed in ${rel(CLI_REPO)}/src since ${ref}`); return { files: [], why: why.join(' · ') } }
    hit.nodes.forEach((n) => nodes.add(n))
    why.push(`changed since ${ref}: ${changed.join(', ')} → ${hit.nodes.join(', ')}`)
  }
  if (!nodes.size) return { files, why: '' }
  const selected = files.filter((f) => journeyOfSpec(parse(readFileSync(f, 'utf8')).blocks).some((id) => nodes.has(id)))
  return { files: selected, why: why.join(' · ') }
}

async function run() {
  // --json: the result goes to stdout as one JSON document, the progress lines to stderr.
  if (flags.json) console.log = (...a) => console.error(...a)
  const cli = resolveCli({ ref: flags.ref, cli: flags.cli })
  const all = listSpecs(positional).filter((f) => flags.live || (parse(readFileSync(f, 'utf8')).header.mode ?? 'mocked') !== 'live')
  if (flags.update && !positional.length) { console.error('--update rewrites the design: name the spec(s) to update, e.g. node e2e/e2e.mjs run --update specs/commands/keys/public.cli'); process.exit(2) }
  const { files, why } = selectSpecs(all)
  if (why) console.log(`${why}\n→ ${files.length} of ${all.length} journeys\n`)
  if (!files.length) { console.error('no specs to run'); process.exit(flags.changed ? 0 : 2) }
  const label = flags.label ?? cli.label
  if (flags['dry-run']) {
    const plan = files.map((f) => ({ spec: rel(f), mode: parse(readFileSync(f, 'utf8')).header.mode ?? 'mocked', wouldRewrite: Boolean(flags.update) }))
    if (flags.json) process.stdout.write(JSON.stringify({ cli: cli.label, dryRun: true, selection: why ?? null, specs: plan }, null, 2) + '\n')
    else {
      console.log(`dry run · CLI ${cli.label} (v${cli.version}) · nothing is started, nothing is written\n`)
      for (const s of plan) console.log(`${flags.update ? 'would rewrite' : 'would run'}  ${s.mode.padEnd(7)} ${s.spec}`)
      if (flags.update) console.log(`\n--update replaces each spec above with what the CLI prints now. Drop --dry-run to do it.`)
    }
    process.exit(0)
  }
  const runRoot = join(RUNS_DIR, `${stamp()}-${label}`)
  console.log(`CLI ${cli.label} (v${cli.version}) · ${files.length} spec${files.length === 1 ? '' : 's'} · ${rel(runRoot)}\n`)
  const results = []
  let failed = 0
  let side = ''
  for (const f of files) {
    const name = rel(f).replace(/^specs\//, '').replace(/\.cli$/, '')
    if (sideOf(name) !== side) { side = sideOf(name); console.log(`── ${SIDES[side]}\n`) }
    let r
    try {
      r = await runSpec(f, cli, runRoot, { update: Boolean(flags.update) })
    } catch (err) {
      failed++
      const spec = parse(readFileSync(f, 'utf8'))
      results.push({ name, ok: false, seconds: '0', title: spec.header.title ?? '', mode: spec.header.mode ?? 'mocked', blocks: [], error: err.message,
        journey: journeyOfSpec(spec.blocks).map((id) => ({ id, label: NODES.find((n) => n.id === id)?.label ?? id, ok: false })) })
      console.log(`✖ ${name}\n  ${err.message}\n`)
      continue
    }
    results.push(r)
    const journey = renderJourney(r.journey)
    if (r.ok) console.log(`✔ ${r.name}  ${r.seconds}s\n    ${journey}`)
    else {
      failed++
      const broke = r.journey.find((n) => !n.ok)
      console.log(`✖ ${r.name}  ${r.seconds}s  ${r.updated ? '(spec updated)' : `→ ${rel(r.runDir)}/diff.txt`}`)
      console.log(`    ${journey}${broke ? `   broke at: ${broke.id}` : ''}`)
      if (!flags.quiet) console.log(r.diffText.split('\n').map((l) => `    ${l}`).join('\n'))
      console.log()
    }
  }
  writeReport(runRoot, { label, cli: `${cli.label} (v${cli.version})`, when: new Date().toLocaleString(), results, selection: why })
  console.log(`\n${files.length - failed}/${files.length} journeys completed · ${rel(runRoot)}/report.html`)
  if (flags.json) process.stdout.write(JSON.stringify({ cli: cli.label, run: rel(runRoot), report: `${rel(runRoot)}/report.html`, passed: files.length - failed, failed, selection: why ?? null,
    specs: results.map((r) => ({ spec: r.name, ok: r.ok, seconds: Number(r.seconds), brokeAt: r.ok ? null : r.journey.find((n) => !n.ok)?.id ?? null, error: r.error ?? null, evidence: r.runDir ? rel(r.runDir) : null })) }, null, 2) + '\n')
  process.exit(failed ? 1 : 0)
}

function writeReport(runRoot, data) {
  writeFileSync(join(runRoot, 'run.json'), JSON.stringify({ label: data.label, cli: data.cli, when: data.when, selection: data.selection }))
  writeFileSync(join(runRoot, 'report.html'), standalone(renderReport(data)))
  writeFileSync(join(runRoot, 'journeys.json'), JSON.stringify(data.results.map((r) => ({ spec: r.name, ok: r.ok, seconds: r.seconds, journey: r.journey.map((n) => ({ id: n.id, kind: n.kind, ok: n.ok, detour: n.detour })) })), null, 2))
}

// Rebuild report.html for an earlier run from the journey.json files it saved (after a report change).
function report() {
  const runRoot = resolve(positional[0] ?? '')
  if (!positional[0] || !existsSync(join(runRoot, 'run.json'))) { console.error('usage: e2e report runs/<run>'); process.exit(2) }
  const results = []
  const walk = (d) => { for (const f of readdirSync(d).sort()) { const p = join(d, f); if (statSync(p).isDirectory()) walk(p); else if (f === 'journey.json') results.push(JSON.parse(readFileSync(p, 'utf8'))) } }
  walk(runRoot)
  writeReport(runRoot, { ...JSON.parse(readFileSync(join(runRoot, 'run.json'), 'utf8')), results })
  console.log(`${results.length} journeys · ${rel(runRoot)}/report.html`)
}

// The customer journey at a glance, from real output. Default: the latest run. Several runs combine
// (a mocked run for every path plus a live run for the real agent output); for a spec in more than
// one, the last run named wins.
function flow() {
  let roots = positional.map((p) => resolve(p))
  if (!roots.length) {
    const runs = readdirSync(RUNS_DIR).filter((d) => existsSync(join(RUNS_DIR, d, 'run.json'))).sort()
    roots = [join(RUNS_DIR, runs.at(-1) ?? '')]
  }
  if (!roots.every((r) => existsSync(join(r, 'run.json')))) { console.error('usage: e2e flow [runs/<run>…] [--out flow.html] [--fragment <file>]'); process.exit(2) }
  const bySpec = new Map()
  const walk = (d) => { for (const f of readdirSync(d).sort()) { const p = join(d, f); if (statSync(p).isDirectory()) walk(p); else if (f === 'journey.json') { const j = JSON.parse(readFileSync(p, 'utf8')); bySpec.set(j.name.replace(/^(commands|onboarding)\//, ''), j) } } }
  roots.forEach(walk)
  const results = [...bySpec.values()]
  const meta = { when: new Date().toLocaleDateString(), label: roots.map((r) => JSON.parse(readFileSync(join(r, 'run.json'), 'utf8')).label).join(' + ') }
  const out = resolve(flags.out ?? 'flow.html')
  writeFileSync(out, standalone(renderFlow(results, { ...meta, mermaidScript: true })))
  if (flags.fragment) writeFileSync(resolve(flags.fragment), renderFlow(results, { ...meta, mermaidScript: false }))
  console.log(`${results.length} journeys from ${roots.map(rel).join(', ')} · ${rel(out)}`)
}

// The journey map from the specs alone: every node, the journeys through it, and the CLI source
// behind it — the "touching" relation `run --touching` and `run --changed` use.
function journeys() {
  const files = listSpecs(positional)
  const through = new Map(NODES.map((n) => [n.id, []]))
  const paths = []
  for (const f of files) {
    const spec = parse(readFileSync(f, 'utf8'))
    const name = rel(f).replace(/^specs\//, '').replace(/\.cli$/, '')
    const j = journeyOfSpec(spec.blocks)
    paths.push({ name, mode: spec.header.mode ?? 'mocked', j })
    for (const id of new Set(j)) (through.get(id) ?? through.set(id, []).get(id)).push(name)
  }
  console.log('Nodes · journeys through each · CLI source behind it\n')
  for (const n of NODES) {
    const list = through.get(n.id)
    if (!list.length && !flags.all) continue
    console.log(`${n.id.padEnd(18)} ${String(list.length).padStart(3)}   ${n.label.padEnd(34)} ${n.src.join(', ')}`)
  }
  console.log('\nJourneys\n')
  for (const p of paths) console.log(`${p.mode.padEnd(7)} ${p.name.padEnd(44)} ${p.j.join(' → ')}`)
}

function login() {
  const cli = resolveCli({ ref: flags.ref, cli: flags.cli })
  mkdirSync(E2E_HOME, { recursive: true })
  const authFile = join(E2E_HOME, '.config/fingerprint/auth.json')
  if (process.env.FP_E2E_AUTH_JSON) {
    // CI: the e2e account's saved login handed in as a secret instead of a browser round-trip.
    mkdirSync(join(E2E_HOME, '.config/fingerprint'), { recursive: true })
    writeFileSync(authFile, process.env.FP_E2E_AUTH_JSON, { mode: 0o600 })
  } else {
    const cwd = join(RUNS_DIR, '.empty')
    mkdirSync(cwd, { recursive: true })
    const res = spawnSync(process.execPath, [cli.path, 'login'], {
      cwd,
      stdio: 'inherit',
      env: { ...process.env, HOME: E2E_HOME, FINGERPRINT_ENV: flags.env ?? 'staging' },
    })
    if (res.status !== 0) process.exit(res.status ?? 1)
  }
  const auth = JSON.parse(readFileSync(authFile, 'utf8'))
  console.log(`\ne2e login saved in ${rel(E2E_HOME)} · workspace ${auth.workspaceId} · ${auth.email ?? ''} · ${auth.managementApiUrl}`)
}

// Drive the CLI by hand once; what you saw and typed becomes a spec to edit.
async function record() {
  const out = flags.out
  if (!out) { console.error('record needs --out specs/<name>.cli'); process.exit(2) }
  const cli = resolveCli({ ref: flags.ref, cli: flags.cli })
  const header = { title: flags.title ?? out.replace(/.*\//, '').replace(/\.cli$/, ''), mode: flags.live ? 'live' : 'mocked' }
  if (!flags.live) header.auth = flags.auth ?? 'none'
  if (flags.repo) header.repo = flags.repo
  if (flags.backend) header.backend = flags.backend
  const runDir = join(RUNS_DIR, `${stamp()}-record`)
  const repo = prepareRepo(header.repo, join(runDir, 'repo'))
  const backend = header.backend ? prepareRepo(header.backend, join(runDir, 'backend')) : undefined
  const world = await setupEnvironment(header, runDir, repo, backend)
  console.log(`recording · ${rel(runDir)} · type at the prompts, the session ends when the CLI exits\n`)
  const res = await runCommand({
    cmd: process.execPath,
    args: [cli.path, ...positional],
    cwd: repo,
    env: world.env,
    answers: null,
    timeoutMs: 60 * 60_000,
    onData: (d) => { process.stdout.write(d); world.onData?.(d) },
  })
  await world.close()
  const normalize = (l) => (backend ? l.replaceAll(backend, '$BACKEND') : l).replaceAll(repo, '$REPO').replaceAll(world.home, '$HOME')
  const block = { args: positional, exit: res.exitCode, segments: res.frames.map((f) => f.map(normalize)), inputs: res.sent }
  mkdirSync(resolve(out, '..'), { recursive: true })
  writeFileSync(resolve(out), serialize(header, [block]))
  console.log(`\n\nwrote ${out} — edit it, then: node e2e/e2e.mjs run ${out}`)
}

function list() {
  if (flags.json) return console.log(JSON.stringify(listSpecs(positional).map((f) => { const { header } = parse(readFileSync(f, 'utf8')); return { spec: rel(f), mode: header.mode ?? 'mocked', title: header.title ?? '', auth: header.auth ?? null, repo: header.repo ?? null } }), null, 2))
  for (const f of listSpecs(positional)) {
    const { header } = parse(readFileSync(f, 'utf8'))
    console.log(`${(header.mode ?? 'mocked').padEnd(7)} ${rel(f).padEnd(48)} ${header.title ?? ''}`)
  }
}

// The source the build came from: the checkout itself, or the worktree `--ref` built.
const srcRepoOf = (cli) => (flags.ref ? dirname(dirname(cli.path)) : CLI_REPO)
const WAIVERS = join(ROOT, 'coverage', 'waivers.txt')
const BASELINE = join(ROOT, 'coverage', 'baseline.txt')
const FEATURES = join(CLI_REPO, '.claude', 'skills', 'verify-fingerprint-cli', 'features')

function surface() {
  const s = readSurface(resolveCli({ ref: flags.ref, cli: flags.cli }), CLI_REPO)
  if (flags.json) return console.log(JSON.stringify(s, null, 2))
  console.log('Commands and flags\n')
  for (const c of s.commands) console.log(`  ${c.name.padEnd(32)} ${c.options.map((o) => o.long + (o.value ? ` ${o.value}` : '')).join('  ')}`)
  console.log('\nPrompts\n')
  for (const p of s.prompts) console.log(`  ${`${p.file}:${p.line}`.padEnd(34)} ${p.kind.padEnd(8)} ${p.message ?? '(dynamic message)'}`)
  console.log('\nError codes\n')
  for (const e of s.errors) console.log(`  ${e.code.padEnd(28)} ${e.at.join(', ')}`)
  console.log('\nEnvironment variables the CLI reads (not gated yet)\n')
  for (const e of s.env) console.log(`  ${e.name.padEnd(34)} ${e.at.join(', ')}`)
}

// The gate: every cell of the surface has a spec that reaches it or a written reason why not, and
// every command has a home in the feature map.
function coverage() {
  const cli = resolveCli({ ref: flags.ref, cli: flags.cli })
  const specs = listSpecs([]).map((f) => ({ name: rel(f).replace(/^specs\//, '').replace(/\.cli$/, ''), text: readFileSync(f, 'utf8') }))
  const evidence = errorEvidence(RUNS_DIR)
  const { rows, problems } = computeCoverage({ surface: readSurface(cli, srcRepoOf(cli)), specs, waivers: readWaivers(WAIVERS), features: readFeatures(FEATURES), evidence })
  const open = rows.filter((r) => r.status === 'open')
  // Specs that were renamed or removed leave old runs behind; only a spec that exists can be "failing".
  evidence.failing = evidence.failing.filter((n) => specs.some((sp) => sp.name === n))
  // The ratchet: coverage/baseline.txt lists the cells that were open when it was last written.
  // A cell that is open and not listed is a new gap; a listed cell that is no longer open is progress
  // the baseline has to record, so the same gap cannot quietly come back.
  const hasBaseline = existsSync(BASELINE) && !flags.strict
  const listed = hasBaseline ? readFileSync(BASELINE, 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#')) : []
  const newGaps = hasBaseline ? open.filter((r) => !listed.includes(r.id)).map((r) => r.id) : []
  const closed = listed.filter((id) => !open.some((r) => r.id === id))
  if (flags['update-baseline']) {
    if (existsSync(BASELINE) && newGaps.length && !flags['accept-new']) { console.error(`refusing to add ${newGaps.length} new gap${newGaps.length === 1 ? '' : 's'} to the baseline:\n${newGaps.map((id) => `    · ${id}`).join('\n')}\n\nWrite a spec for each, or waive it with a reason in ${rel(WAIVERS)}. To accept them anyway: --update-baseline --accept-new`); process.exit(1) }
    writeFileSync(BASELINE, `# Cells of the CLI surface that had no spec when this file was last written. Written by\n# \`node e2e/e2e.mjs coverage --update-baseline\`; do not edit by hand. \`e2e coverage\` fails on an open cell\n# that is not listed here, so the list only ever gets shorter.\n${open.map((r) => r.id).sort().join('\n')}\n`)
    console.log(`${rel(BASELINE)}: ${open.length} open cell${open.length === 1 ? '' : 's'} recorded${closed.length ? ` · ${closed.length} closed since last time` : ''}`)
    process.exit(0)
  }
  if (flags.json) console.log(JSON.stringify({ cli: cli.label, rows: rows.map(({ match, ...r }) => r), problems, baseline: hasBaseline ? { newGaps, closed } : null }, null, 2))
  else {
    console.log(`CLI ${cli.label} (v${cli.version}) · ${specs.length} specs · error codes from the passing runs of ${evidence.specs} spec${evidence.specs === 1 ? '' : 's'} in ${rel(RUNS_DIR)}/\n`)
    const kinds = { cmd: 'Commands', flag: 'Flags', auth: 'Session states', prompt: 'Prompts', error: 'Error codes' }
    for (const [kind, title] of Object.entries(kinds)) {
      const of = rows.filter((r) => r.kind === kind)
      const n = (st) => of.filter((r) => r.status === st).length
      console.log(`${title.padEnd(15)} ${String(n('covered')).padStart(3)}/${String(of.length).padEnd(3)} covered${n('waived') ? ` · ${n('waived')} waived` : ''}${n('open') ? ` · ${n('open')} open` : ''}`)
      if (kind === 'auth') {
        // One row per command, one column per state: ✔ a spec starts there, ~ waived, · nothing yet.
        const mark = { covered: '✔', waived: '~', open: '·' }
        for (const cmd of [...new Set(of.map((r) => r.command))]) console.log(`    ${cmd.padEnd(32)} ${of.filter((r) => r.command === cmd).map((r) => `${mark[r.status]} ${r.auth}`).join('   ')}`)
      } else if (flags.open) for (const r of of.filter((r) => r.status === 'open')) console.log(`    · ${r.id.slice(kind.length + 1)}`)
      else for (const r of of) console.log(`    ${r.status === 'covered' ? '✔' : r.status === 'waived' ? '~' : '·'} ${r.id.slice(kind.length + 1)}${r.status === 'covered' ? `   ← ${r.by.length} spec${r.by.length === 1 ? '' : 's'}` : r.waiver ? `   (${r.waiver.reason})` : ''}`)
      console.log()
    }
    // A cell is credited to a spec that exists; whether that spec passes is the run's verdict.
    if (evidence.failing.length) console.log(`${evidence.failing.length} spec${evidence.failing.length === 1 ? '' : 's'} failed in their newest run, so the cells they reach are designed but not proven:\n    ${evidence.failing.join('\n    ')}\n`)
    if (problems.length) console.log(`Map problems\n${problems.map((p) => `    ✖ ${p}`).join('\n')}\n`)
    const covered = rows.filter((r) => r.status === 'covered').length
    console.log(`${covered}/${rows.length} cells covered · ${rows.length - covered - open.length} waived · ${open.length} open${problems.length ? ` · ${problems.length} map problem${problems.length === 1 ? '' : 's'}` : ''}`)
    if (hasBaseline) {
      if (newGaps.length) console.log(`\n✖ ${newGaps.length} new gap${newGaps.length === 1 ? '' : 's'} — not in ${rel(BASELINE)}, so this change added surface without a spec:\n${newGaps.map((id) => `    · ${id}`).join('\n')}\n  Write a spec for each, or waive it with a reason in ${rel(WAIVERS)}.`)
      if (closed.length) console.log(`\n✖ ${closed.length} cell${closed.length === 1 ? ' is' : 's are'} no longer open but still in the baseline. Record the progress: node e2e/e2e.mjs coverage --update-baseline`)
      if (!newGaps.length && !closed.length) console.log(`✔ no new gaps against ${rel(BASELINE)} (${listed.length} known)`)
    }
  }
  if (hasBaseline) process.exit(newGaps.length || closed.length || problems.length ? 1 : 0)
  process.exit(open.length || problems.length ? 1 : 0)
}

// Read-only: is this checkout able to drive the CLI, and is the build the one you think it is?
async function doctor() {
  const checks = []
  const check = (name, fn) => { try { const d = fn(); checks.push({ name, ok: d !== false, detail: d === true || d === false ? '' : d }) } catch (e) { checks.push({ name, ok: false, detail: e.message.split('\n')[0] }) } }
  let cli
  check('CLI build', () => { cli = resolveCli({ ref: flags.ref, cli: flags.cli }); return `${cli.label} · ${rel(cli.path)}` })
  if (cli) {
    check('CLI starts', () => {
      const out = spawnSync(process.execPath, [cli.path, '--version'], { encoding: 'utf8' })
      if (out.status !== 0 || out.stdout.trim() !== cli.version) throw new Error(`--version printed "${out.stdout.trim()}", package.json says ${cli.version}`)
      return `v${cli.version}`
    })
    if (!flags.ref && !flags.cli) check('build is newer than src', () => {
      const newest = (d) => readdirSync(d).reduce((m, f) => { const p = join(d, f); const s = statSync(p); return Math.max(m, s.isDirectory() ? newest(p) : s.mtimeMs) }, 0)
      if (newest(join(CLI_REPO, 'src')) > statSync(cli.path).mtimeMs) throw new Error(`src changed after the last build — run: (cd ${CLI_REPO} && pnpm run build)`)
      return true
    })
  }
  // The whole suite stands on this: a real pseudo-terminal that a child process writes into.
  try {
    const pty = (await import('node-pty')).default
    const seen = await new Promise((done, fail) => {
      let out = ''
      const t = pty.spawn(process.execPath, ['-e', 'process.stdout.write(String(process.stdout.isTTY))'], { cols: 80, rows: 24 })
      t.onData((d) => (out += d))
      t.onExit(() => done(out))
      setTimeout(() => fail(new Error('no exit after 5s')), 5000).unref()
    })
    checks.push({ name: 'terminal (node-pty)', ok: seen.includes('true'), detail: seen.includes('true') ? 'child sees a TTY' : `child printed "${seen}"` })
  } catch (e) { checks.push({ name: 'terminal (node-pty)', ok: false, detail: `${e.message.split('\n')[0]} — run: pnpm install` }) }
  check('specs parse', () => `${listSpecs([]).map((f) => parse(readFileSync(f, 'utf8'))).length} specs`)
  const live = existsSync(join(E2E_HOME, '.config/fingerprint/auth.json'))
  const stacks = existsSync(join(STACKS_REPO, 'stacks'))
  if (flags.json) { console.log(JSON.stringify({ ok: checks.every((c) => c.ok), checks, sampleStacks: stacks, liveLogin: live }, null, 2)); process.exit(checks.every((c) => c.ok) ? 0 : 1) }
  for (const c of checks) console.log(`${c.ok ? '✔' : '✖'} ${c.name.padEnd(26)} ${c.detail}`)
  console.log(`${stacks ? '✔' : '·'} ${'sample stacks (onboarding)'.padEnd(26)} ${stacks ? `${readdirSync(join(STACKS_REPO, 'stacks')).length} stacks` : `none at ${STACKS_REPO} — only the onboarding specs need them: clone fingerprintjs/sample-stacks and set STACKS_REPO`}`)
  console.log(`${live ? '✔' : '·'} ${'e2e login (live specs)'.padEnd(26)} ${live ? rel(E2E_HOME) : 'not signed in — only needed for --live: node e2e/e2e.mjs login'}`)
  process.exit(checks.every((c) => c.ok) ? 0 : 1)
}

const commands = { run, journeys, report, flow, login, record, list, surface, coverage, doctor }

// One entry per command: what it is for, how to call it, what it changes. `e2e <command> --help`.
const HELP = {
  run: { does: 'Run specs against a CLI build and write the evidence to runs/<time>-<cli>/.', usage: 'e2e run [spec|dir ...] [--ref <git-ref> | --cli <dist/index.js>] [--live] [--touching <node,…>] [--changed [<git-ref>]] [--label <name>] [--quiet] [--json] [--dry-run] [--update]',
    notes: ['No spec named: every mocked spec. --live adds the staging specs (needs `e2e login`; one run at a time).', '--touching / --changed narrow the run to journeys through the named screens or the CLI files changed since <ref>.', '--dry-run prints the specs that would run and stops. Use it before --update.', '--update REWRITES the named spec files with what the CLI prints now. Specs are the design: only for a spec you mean to change.', '--json: one JSON document on stdout (per spec: ok, brokeAt, evidence dir); progress goes to stderr.', 'Exit 0 all passed, 1 a spec failed, 2 nothing to run or bad arguments.'],
    examples: ['node e2e/e2e.mjs run specs/commands/keys', 'node e2e/e2e.mjs run --changed --json', 'node e2e/e2e.mjs run --update --dry-run specs/commands/keys/public.cli'] },
  record: { does: 'Drive the CLI by hand and save the session as a spec file.', usage: 'e2e record --out specs/<name>.cli [--repo stacks/<name>] [--backend stacks/<name>] [--auth none|live|expired|expired-no-refresh] [--title <text>] [--live] -- <fingerprint args>',
    notes: ['Writes (and overwrites) the file given to --out. Nothing else is changed.', 'Interactive: needs a terminal.'], examples: ['node e2e/e2e.mjs record --out specs/commands/subdomains/list-empty.cli --auth live -- subdomains list'] },
  list: { does: 'List the specs with their mode and title. Read-only.', usage: 'e2e list [spec|dir ...] [--json]', examples: ['node e2e/e2e.mjs list specs/commands --json'] },
  journeys: { does: 'The journey map: every screen, and which specs pass through it. Read-only.', usage: 'e2e journeys [spec|dir ...]', examples: ['node e2e/e2e.mjs journeys'] },
  surface: { does: 'Everything a user can meet, read from the CLI itself: commands, flags, prompts, error codes, env vars. Read-only.', usage: 'e2e surface [--ref <git-ref> | --cli <dist/index.js>] [--json]', examples: ['node e2e/e2e.mjs surface --json'] },
  coverage: { does: 'Which parts of the surface the specs reach. Read-only.', usage: 'e2e coverage [--ref <git-ref> | --cli <dist/index.js>] [--open] [--json] [--strict] [--update-baseline [--accept-new]]',
    notes: ['Exit 1 while a command, flag, session state, prompt or error code has neither a spec nor a line in coverage/waivers.txt, or the feature map is out of step with the CLI.', '--open lists only the uncovered cells.', 'With coverage/baseline.txt present the gate is a ratchet: exit 1 only for an open cell that is not in the baseline (a new gap), or a baseline cell that is no longer open (run --update-baseline to record it). --strict ignores the baseline.', '--update-baseline rewrites coverage/baseline.txt; it refuses to add new gaps unless --accept-new.', 'Error codes are credited from the newest passing run of each spec: run the suite first.'], examples: ['node e2e/e2e.mjs coverage --open'] },
  doctor: { does: 'Is this setup worth driving? Checks the build, the terminal, the sample stacks, the specs. Read-only.', usage: 'e2e doctor [--ref <git-ref> | --cli <dist/index.js>] [--json]', notes: ['Exit 0 ready, 1 a check failed; each failed line says what to run.'], examples: ['node e2e/e2e.mjs doctor'] },
  report: { does: 'Rebuild report.html of an earlier run from its saved data. Writes only that file.', usage: 'e2e report runs/<run>', examples: ['node e2e/e2e.mjs report runs/<run>'] },
  flow: { does: 'The customer journey at a glance, from a run\'s real output. Writes flow.html (or --out).', usage: 'e2e flow [runs/<run> ...] [--out flow.html]', examples: ['node e2e/e2e.mjs flow'] },
  login: { does: 'One-time: sign the e2e staging account in. The session is kept in .home/, never in your own login.', usage: 'e2e login [--env staging]', notes: ['Opens a browser and needs a person. Only --live specs need it.'], examples: ['node e2e/e2e.mjs login'] },
}
const printHelp = (name) => {
  const h = HELP[name]
  console.log(`${h.does}\n\nusage: ${h.usage}`)
  for (const n of h.notes ?? []) console.log(`  · ${n}`)
  console.log(`\nexample${h.examples.length > 1 ? 's' : ''}:\n${h.examples.map((e) => `  ${e}`).join('\n')}`)
}
const overview = () => `usage: e2e <command> [options]   (CLI_REPO=${CLI_REPO})\n\n${Object.keys(commands).map((c) => `  ${c.padEnd(9)} ${HELP[c].does}`).join('\n')}\n\ne2e <command> --help for the options. Start with: node e2e/e2e.mjs doctor`

if (command === 'help' || (!command && flags.help)) {
  if (positional[0] && HELP[positional[0]]) printHelp(positional[0]); else console.log(overview())
  process.exit(0)
}
if (!commands[command]) {
  if (command) {
    const near = Object.keys(commands).find((c) => c.startsWith(command.slice(0, 3)) || command.startsWith(c.slice(0, 3)))
    console.error(`unknown command "${command}"${near ? ` — did you mean "${near}"?` : ''}\n`)
  }
  console.error(overview())
  process.exit(2)
}
if (flags.help) { printHelp(command); process.exit(0) }
await commands[command]()
