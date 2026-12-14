// The customer journey at a glance, built from a run's real terminal output: one flowchart with
// every screen once (commands are entry points, answers and states are the arrows), then one line
// per screen saying what happens there, with the real CLI text folded away under it.
import { ELLIPSIS } from './spec.mjs'
import { commandNode, lineNode, nodeById, readPrompt } from './journey.mjs'
import { ROADMAP, STATUS } from './roadmap.mjs'

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]))

// Stack-specific words in a prompt, so angular / vue / express share one screen.
const generalize = (text) => text?.replace(/\(fingerprint-[^)]*\)/g, '(skills for the detected stack)')

// The screens one journey actually went through, from the actual side of its diff ops.
function screensOf(result) {
  const out = []
  let cur = null
  const open = (id, extra = {}) => { cur = { id, lines: [], ...extra }; out.push(cur); return cur }
  result.blocks.forEach((b, bi) => {
    open(commandNode(b.args), { cmd: `fingerprint${b.args.length ? ` ${b.args.join(' ')}` : ''}`, entry: true, block: bi })
    cur.lines.push(`$ fingerprint ${b.args.join(' ')}`)
    b.segments.forEach((ops, si) => {
      for (const o of ops) {
        if (o.act === undefined) continue
        const id = lineNode(o.act)
        if (id && id !== 'install') open(id) // installing is part of the agent step
        cur.lines.push(o.act)
        readPrompt(cur, o.act)
      }
      if (si < b.inputs.length) {
        if (cur.question && cur.answer === undefined) cur.typed = b.inputs[si]
        cur.lines.push(`> ${b.inputs[si]}`)
      }
    })
  })
  return out
}

// The state a command started in, for labelling forks the user did not choose. The spec header says
// how the journey began; an earlier command in the same spec may have signed in or out since.
function stateOf(result, screens, block = 0) {
  const h = result.header ?? {}
  let auth = { none: 'not signed in', expired: 'session expired', 'expired-no-refresh': 'session expired' }[h.auth] ?? 'signed in'
  for (const s of screens) {
    if (s.entry && s.block >= block) break
    if (s.id === 'logged-out') auth = 'not signed in'
    if (s.id === 'signed-in') auth = 'signed in'
  }
  const analyze = screens.find((s) => s.id === 'analyze')
  const has = (what) => analyze?.lines.some((l) => new RegExp(`^│ ${what}\\s+(?!not found)\\S`).test(l))
  const app = analyze ? (has('Frontend') || has('Backend') ? 'app found' : 'no app found') : ''
  const backend = analyze ? (has('Backend') ? 'backend in repo' : h.backend ? 'backend elsewhere' : 'no backend') : ''
  const cmd = (screens[0]?.cmd ?? '').replace(/^fingerprint ?/, '') || 'fingerprint'
  // What the audit found in the repo: a resumed journey shows the progress screen, a fresh one never does.
  const repo = analyze ? (screens.some((s) => s.id === 'progress') ? 'Fingerprint already installed' : 'nothing installed yet') : ''
  return { auth, app, backend, repo, cmd }
}
const STATE_ATTRS = ['auth', 'app', 'backend', 'repo', 'cmd']

export function buildGraph(results) {
  const nodes = new Map()
  const edges = new Map()
  const node = (s) => {
    const key = s.cmd ?? s.id
    if (!nodes.has(key)) {
      const def = nodeById(s.id)
      nodes.set(key, { key, id: s.id, kind: s.cmd ? 'cmd' : def?.kind ?? 'auto', label: s.cmd ? s.cmd : generalize(s.question) ?? def?.label ?? s.id, what: def?.what ?? '', options: [], samples: [] })
    }
    const n = nodes.get(key)
    for (const o of s.options ?? []) if (!n.options.includes(o)) n.options.push(o) // every option the prompt ever offered
    return n
  }
  for (const r of results) {
    const screens = screensOf(r)
    let state = stateOf(r, screens)
    screens.forEach((s, i) => {
      if (s.entry) state = stateOf(r, screens, s.block)
      const n = node(s)
      n.samples.push({ lines: s.lines, live: r.mode === 'live' })
      const next = screens[i + 1]
      const answer = s.question ? s.answer ?? s.typed ?? '' : null
      if (!next || next.entry) {
        // The command ends here. An answer that ends it points at "done"; so does a command that
        // printed its result without any further screen (whoami, keys public when signed in), so the
        // row can tell that way apart from the signed-out one.
        if (answer === null && !s.entry) return
        if (!nodes.has('end')) nodes.set('end', { key: 'end', id: 'end', kind: 'end', label: 'done', what: '', samples: [] })
        const k = `${n.key}|${answer ?? ''}|end`
        if (!edges.has(k)) edges.set(k, { from: n.key, to: 'end', answer, states: [] })
        edges.get(k).states.push(state)
        return
      }
      const k = `${n.key}|${answer ?? ''}|${node(next).key}`
      if (!edges.has(k)) edges.set(k, { from: n.key, to: node(next).key, answer, states: [] })
      edges.get(k).states.push(state)
    })
  }
  // Label state forks: when a screen continues in more than one way without a question, name the one
  // thing that tells the ways apart (signed in / not signed in, app found / no app found, backend…).
  const values = (e, attr) => [...new Set(e.states.map((st) => st[attr]))].filter(Boolean)
  // Each way gets the first attribute whose values it shares with none of the other ways; a way that
  // shares every attribute with another (the usual path) stays unlabelled.
  for (const n of nodes.values()) {
    const auto = [...edges.values()].filter((e) => e.from === n.key && e.answer === null)
    for (const e of auto) {
      const attr = auto.length > 1 && STATE_ATTRS.find((a) => values(e, a).length && auto.every((f) => f === e || !values(e, a).some((v) => values(f, a).includes(v))))
      e.label = attr ? values(e, attr).join(' / ') : ''; e.attr = attr || ''
    }
  }
  return { nodes, edges: [...edges.values()] }
}

const ENTRY_ORDER = ['fingerprint integrate', 'fingerprint', 'fingerprint login', 'fingerprint keys', 'fingerprint whoami', 'fingerprint logout']

// Reading order: the integrate story first, then the other commands, each followed by what it reaches.
function orderNodes({ nodes, edges }) {
  const entries = [...nodes.values()].filter((n) => n.kind === 'cmd').sort((a, b) => {
    const ia = ENTRY_ORDER.indexOf(a.key), ib = ENTRY_ORDER.indexOf(b.key)
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || a.key.localeCompare(b.key)
  })
  const seen = new Set()
  const out = []
  const visit = (n) => {
    if (seen.has(n.key)) return
    seen.add(n.key); out.push(n)
    for (const e of edges.filter((e) => e.from === n.key)) visit(nodes.get(e.to))
  }
  entries.forEach(visit)
  return out
}

const mid = (key) => 'n_' + key.replace(/[^a-z0-9]+/gi, '_')
const wrap = (text) => esc(text).replace(/"/g, '#quot;')
const q = (text) => text

// One chart for a set of entry commands and everything reachable from them.
// The phases of the journey: every screen has a fixed column, so the chart reads left to right.
const PHASES = [
  ['Start', (n) => n.kind === 'cmd'],
  ['Sign in', (n) => ['sign-in-offer', 'account-question', 'browser-sign-in', 'browser-sign-up', 'signed-in', 'not-logged-in', 'logged-out', 'cannot-start', 'which-key'].includes(n.id)],
  ['Analyze', (n) => ['analyze', 'no-app'].includes(n.id)],
  ['Configure', (n) => ['env-vars', 'progress', 'confirm', 'backend-path'].includes(n.id)],
  ['Apply', (n) => ['agent-frontend', 'agent-backend', 'install'].includes(n.id)],
  ['Next steps', (n) => ['whats-next', 'subdomain', 'end'].includes(n.id)],
]

// `drawn` holds the screens an earlier chart already shows: this chart reaches them but stops there.
function renderMermaid(graph, entries, drawn = new Set()) {
  const keys = new Set()
  const visit = (k) => { if (keys.has(k)) return; keys.add(k); if (drawn.has(k)) return; graph.edges.filter((e) => e.from === k).forEach((e) => visit(e.to)) }
  entries.forEach((n) => visit(n.key))
  const shape = { cmd: (t) => `(["$ ${t}"])`, user: (t) => `{{"${t}"}}`, auto: (t) => `["${t}"]`, agent: (t) => `[["${t}"]]`, end: (t) => `(("${t}"))` }
  const short = (n) => (n.kind === 'cmd' ? n.label : nodeById(n.id)?.label ?? n.label)
  const lines = [`%%{init: {"flowchart": {"nodeSpacing": 14, "rankSpacing": 36, "htmlLabels": true}}}%%`, 'flowchart LR']
  PHASES.forEach(([title, pick], i) => {
    const members = [...keys].map((k) => graph.nodes.get(k)).filter(pick)
    if (!members.length) return
    lines.push(`  subgraph p${i} ["${title}"]`, '    direction TB')
    for (const n of members) lines.push(`    ${mid(n.key)}${shape[n.kind](q(wrap(short(n))))}:::${n.kind === 'end' ? 'fin' : n.kind}`)
    lines.push('  end')
  })
  for (const e of graph.edges) {
    if (!keys.has(e.from) || !keys.has(e.to) || drawn.has(e.from)) continue
    const label = e.answer !== null ? e.answer || '(Enter)' : e.label
    lines.push(`  ${mid(e.from)} ${e.answer !== null ? '-->' : '-.->'}${label ? `|"${q(wrap(label))}"|` : ''} ${mid(e.to)}`)
  }
  for (const k of keys) lines.push(`  click ${mid(k)} href "#${mid(k)}"`)
  for (const k of keys) if (k !== 'end') drawn.add(k)
  lines.push('  classDef cmd fill:#dbe7f7,stroke:#3b6ea8,color:#16304f')
  lines.push('  classDef user fill:#ece4f8,stroke:#7a56b8,color:#3a2566')
  lines.push('  classDef auto fill:#eef0f3,stroke:#8a8f99,color:#2d3138')
  lines.push('  classDef agent fill:#dcf3ec,stroke:#1f8a72,color:#0f4a3d')
  lines.push('  classDef fin fill:#f3efe8,stroke:#b5471f,color:#6b2a10')
  lines.push('  classDef phase fill:none,stroke:#c9c5bc,color:#6b6861,stroke-dasharray:4 3')
  PHASES.forEach((_, i) => lines.push(`  class p${i} phase`))
  return lines.join('\n')
}

function renderTerminal(lines, max = 60) {
  const html = lines.slice(0, max).map((l) => {
    if (l.startsWith('$ ')) return `<div class="cmd">${esc(l)}</div>`
    if (l.startsWith('> ')) return `<div class="keys">${esc(l)}</div>`
    return `<div>${esc(l === ELLIPSIS ? '' : l)}</div>`
  })
  if (lines.length > max) html.push(`<div class="dim">… ${lines.length - max} more lines</div>`)
  return `<pre class="term">${html.join('')}</pre>`
}

function renderStep(n) {
  const sample = n.samples.find((s) => s.live) ?? n.samples[0]
  const who = { cmd: 'you run', user: 'you answer', auto: 'automatic', agent: 'agent' }[n.kind]
  return `<details class="step" id="${mid(n.key)}">
<summary><span class="chip k-${n.kind}">${esc(n.kind === 'cmd' ? '$ ' + n.key : n.label)}</span><span class="who">${who}</span><span class="what">${esc(n.what).replace(/`([^`]+)`/g, '<code>$1</code>')}</span></summary>
${sample ? renderTerminal(sample.lines) : ''}
</details>`
}

// The main path: from `fingerprint integrate`, always take the most-travelled way on. Everything
// else is a branch off one of its steps.
function mainPath(graph) {
  const path = []
  const seen = new Set()
  let key = 'fingerprint integrate'
  while (key && !seen.has(key) && key !== 'end') {
    seen.add(key); path.push(key)
    const out = graph.edges.filter((e) => e.from === key && !seen.has(e.to)).sort((a, b) => b.states.length - a.states.length)
    key = out[0]?.to
  }
  return path
}

const who = { cmd: 'you run', user: 'you answer', auto: 'automatic', agent: 'agent' }
const codeify = (t) => esc(t).replace(/`([^`]+)`/g, '<code>$1</code>')
const edgeText = (e) => (e.answer !== null ? `<span class="opt">${esc(e.answer || '(Enter)')}</span>` : e.label ? `<span class="state">${esc(e.label)}</span>` : '')

// Sign-in is one experience shared by every command; the onboarding chart shows it in full, the
// command rows just say "signs you in first".
const SIGN_IN = ['sign-in-offer', 'account-question', 'browser-sign-in', 'browser-sign-up', 'signed-in']
const isOnboardingEntry = (key) => /^fingerprint( integrate.*)?$/.test(key)

// A branch: follow it until it rejoins the main path, ends, or forks again.
function renderBranch(graph, e, stepOf, { foldSignIn = false, far = false } = {}) {
  const parts = [edgeText(e)]
  let key = e.to
  const seen = new Set()
  while (true) {
    if (key === 'end') { parts.push('<span class="arrow">→</span><span class="done">done</span>'); break }
    if (stepOf.has(key) && stepOf.get(key) > 1) { parts.push(`<span class="arrow">→</span><a class="rejoin" href="#step-${stepOf.get(key)}">continues ${far ? 'in onboarding ' : ''}at step ${stepOf.get(key)}</a>`); break }
    if (seen.has(key)) break
    seen.add(key)
    const n = graph.nodes.get(key)
    if (foldSignIn && SIGN_IN.includes(n.id)) { parts.push(`<span class="arrow">→</span><a class="chip k-user" href="#${mid(key)}">Sign in</a><span class="arrow">→</span><span class="done">then as when signed in</span>`); break }
    parts.push(`<span class="arrow">→</span><a class="chip k-${n.kind}" href="#${mid(key)}">${esc(n.kind === 'cmd' ? '$ ' + n.key : nodeById(n.id)?.label ?? n.label)}</a>`)
    const out = graph.edges.filter((x) => x.from === key)
    const extra = untaken(graph, key)
    if (!out.length && !extra.length) break
    if (out.length === 1 && !extra.length) { const x = out[0]; if (edgeText(x)) parts.push('<span class="arrow">→</span>', edgeText(x)); key = x.to; continue }
    return `<li>${parts.join('')}<ul class="branches">${out.map((x) => renderBranch(graph, x, stepOf, { foldSignIn, far })).join('')}${extra}</ul></li>`
  }
  return `<li>${parts.join('')}</li>`
}

// Options a prompt offered that no run picked: still part of the journey, shown without a continuation.
function untaken(graph, key) {
  const n = graph.nodes.get(key)
  if (!n?.options.length) return ''
  const taken = new Set(graph.edges.filter((e) => e.from === key).map((e) => e.answer))
  return n.options.filter((o) => !taken.has(o)).map((o) => `<li><span class="opt untaken">${esc(o)}</span></li>`).join('')
}

function renderStepRow(graph, key, i, stepOf, entries) {
  const n = graph.nodes.get(key)
  const sample = n.samples.find((s) => s.live) ?? n.samples[0]
  const out = graph.edges.filter((e) => e.from === key)
  const next = stepOf.get(key) + 1
  const onPath = out.filter((e) => stepOf.get(e.to) === next)
  const branches = out.filter((e) => stepOf.get(e.to) !== next)
  if (i === 0) {
    // Start: each way in, with what happens first for it.
    return `<li class="step" id="step-1"><a id="${mid(key)}"></a>
<div class="head"><span class="num">1</span><span class="start">Start</span><span class="who">you run one of these</span></div>
<ul class="entries">${entries.map((k, j) => {
      const c = graph.nodes.get(k)
      const out = graph.edges.filter((e) => e.from === k)
      const base = k.split(' ').slice(0, 2).join(' ')
      const explained = entries.slice(0, j).some((o) => o.split(' ').slice(0, 2).join(' ') === base)
      return `<li><div class="head"><span class="chip k-cmd">$ ${esc(k)}</span>${explained ? '' : `<span class="muted small">${codeify(c.what)}</span>`}</div><ul class="branches">${out.map((e) => renderBranch(graph, e, stepOf)).join('')}</ul></li>`
    }).join('')}</ul>
</li>`
  }
  const head = `<span class="chip k-${n.kind}">${esc(nodeById(n.id)?.label ?? n.label)}</span>`
  const label = [...new Set(onPath.filter((e) => e.attr !== 'cmd').map(edgeText).filter(Boolean))].join('')
  return `<li class="step" id="step-${i + 1}"><a id="${mid(key)}"></a>
<div class="head"><span class="num">${i + 1}</span>${head}<span class="who">${who[n.kind]}</span>${label ? `<span class="then">then <span class="arrow">→</span>${label}<span class="arrow">→</span> step ${next}</span>` : ''}</div>
<p class="what">${codeify(n.what)}</p>
${branches.length || untaken(graph, key) ? `<ul class="branches">${branches.map((e) => renderBranch(graph, e, stepOf)).join('')}${untaken(graph, key)}</ul>` : ''}
${sample ? `<details><summary>real terminal output</summary>${renderTerminal(sample.lines)}</details>` : ''}
</li>`
}

// The roadmap: directions from lib/roadmap.mjs, each anchored to the step it would plug into, with a
// mock-up of the screen (clearly marked as such, never recorded output) and the question to settle.
const STATUS_ORDER = Object.keys(STATUS)
function renderMock(lines) {
  return `<pre class="term mock">${lines.map((l) => {
    if (l.startsWith('$ ')) return `<div class="cmd">${esc(l)}</div>`
    if (l.startsWith('# ')) return `<div class="dim">${esc(l)}</div>`
    return `<div>${esc(l)}</div>`
  }).join('')}</pre>`
}
function renderRoadmap(graph, stepOf) {
  const at = (r) => {
    if (r.at === 'commands') return `<a href="#commands">the Commands side</a>`
    const label = nodeById(r.at)?.label ?? r.at
    const step = stepOf.get(r.at)
    return step ? `<a href="#${mid(r.at)}">step ${step} · ${esc(label)}</a>` : `<a href="#onboarding">${esc(label)}</a>`
  }
  // Today's What's next? menu, as the runs show it, with the options the directions would add drawn in.
  const today = graph.nodes.get('whats-next')?.options ?? []
  const stop = today.findIndex((o) => /^Stop here/.test(o))
  const keep = stop < 0 ? today : today.slice(0, stop)
  const added = ROADMAP.filter((r) => r.menu).flatMap((r) => r.menu.map((m) => ({ m, r })))
  const menu = [
    `<div>? What’s next?</div>`,
    ...keep.map((o, i) => `<div>${i === 0 ? '❯' : ' '} ${esc(o)}</div>`),
    ...added.map(({ m, r }) => `<div class="dim">  ${esc(m)}<a class="tag" href="#rm-${r.id}">${STATUS[r.status].label}</a></div>`),
    ...(stop < 0 ? [] : [`<div>  ${esc(today[stop])}</div>`]),
  ]
  const groups = STATUS_ORDER.map((s) => [s, ROADMAP.filter((r) => r.status === s)]).filter(([, rs]) => rs.length)
  return `<section class="panel menu-grow"><div class="head"><b>How <em>What’s next?</em> grows</b><span class="muted small">today’s options from the runs, the directions’ options dimmed</span></div>
<pre class="term mock">${menu.join('')}</pre></section>
${groups.map(([s, rs]) => `<h3 class="horizon"><span class="rm-status s-${s}">${STATUS[s].label}</span> ${esc(STATUS[s].note)}</h3>
<ul class="others">${rs.map((r) => `<li class="step rm" id="rm-${r.id}">
<div class="head"><span class="rm-status s-${r.status}">${STATUS[r.status].label}</span><b class="rm-title">${codeify(r.title)}</b><span class="side-tag">${r.side}</span><span class="then">plugs in at <span class="arrow">→</span>${at(r)}</span></div>
<p class="what">${codeify(r.pitch)}</p>
${renderMock(r.screen)}
<dl class="rm-meta"><dt>needs</dt><dd>${codeify(r.needs)}</dd><dt>spec</dt><dd><code>${esc(r.spec)}</code> <span class="muted">· to write</span></dd><dt>decide</dt><dd class="ask">${codeify(r.ask)}</dd></dl>
</li>`).join('')}</ul>`).join('\n')}`
}

// The deterministic commands: one row each, the ways it can go by state, the real output folded under.
const COMMAND_ORDER = ['login', 'logout', 'whoami', 'keys', 'subdomains', '--help', '--version']
function renderCommands(graph, stepOf) {
  const rank = (k) => { const i = COMMAND_ORDER.findIndex((c) => k.split(' ')[1]?.startsWith(c)); return i < 0 ? 99 : i }
  const cmds = [...graph.nodes.values()].filter((n) => n.kind === 'cmd' && !isOnboardingEntry(n.key)).sort((a, b) => rank(a.key) - rank(b.key) || a.key.localeCompare(b.key))
  return `<ul class="others">${cmds.map((n, j) => {
    const out = graph.edges.filter((e) => e.from === n.key)
    const sample = n.samples[0]
    const base = n.key.split(' ').slice(0, 2).join(' ')
    const explained = cmds.slice(0, j).some((o) => o.key.split(' ').slice(0, 2).join(' ') === base)
    const foldSignIn = n.id !== 'login' // login *is* the sign-in; every other command just goes through it
    return `<li class="step"><a id="${mid(n.key)}"></a><div class="head"><span class="chip k-cmd">$ ${esc(n.key)}</span><span class="who">you run</span>${explained ? '' : `<span class="muted small">${codeify(n.what)}</span>`}</div>${out.length ? `<ul class="branches">${out.map((e) => renderBranch(graph, e, stepOf, { foldSignIn, far: true })).join('')}</ul>` : ''}${sample ? `<details><summary>real terminal output</summary>${renderTerminal(sample.lines)}</details>` : ''}</li>`
  }).join('')}</ul>`
}

export function renderFlow(results, { when, label, mermaidScript }) {
  const graph = buildGraph(results)
  const order = orderNodes(graph)
  const drawn = new Set()
  const path = mainPath(graph)
  const stepOf = new Map(path.map((k, i) => [k, i + 1]))
  // Every way into onboarding, in reading order.
  const ENTRIES = ['fingerprint integrate', 'fingerprint', 'fingerprint integrate --yes', 'fingerprint integrate --analyze']
  const entries = [...graph.nodes.values()].filter((n) => n.kind === 'cmd' && isOnboardingEntry(n.key)).map((n) => n.key)
    .sort((a, b) => (ENTRIES.indexOf(a) + 1 || 99) - (ENTRIES.indexOf(b) + 1 || 99))
  for (const k of entries) stepOf.set(k, 1)
  return `<title>Fingerprint CLI Journey</title>
<meta name="claude:viewport-fit-sides" content="cover">
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=IBM+Plex+Sans:wght@400;500;600&family=IBM+Plex+Mono:wght@400;500&display=swap">
${mermaidScript ? '<script src="https://cdnjs.cloudflare.com/ajax/libs/mermaid/10.9.1/mermaid.min.js"></script>' : ''}
<style>
/* Layout: one flowchart of the whole journey, then one line per screen with its real output folded under it. */
:root {
  --bg: #f7f6f3; --panel: #ffffff; --fg: #1d1c1a; --muted: #6b6861; --line: #e2dfd8; --accent: #b5471f;
  --cmd: #1f3a5f; --cmd-bg: #e6eef8; --user: #5a3d8a; --user-bg: #efe9f8; --auto: #4b4f57; --auto-bg: #eceef1; --agent: #0f6b5b; --agent-bg: #dff3ee;
  --term-bg: #15171b; --term-fg: #d7dae0; --term-dim: #6f7580;
  --sans: "IBM Plex Sans", system-ui, -apple-system, "Segoe UI", sans-serif; --mono: "IBM Plex Mono", ui-monospace, Menlo, Consolas, monospace;
}
@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) {
  --bg: #121315; --panel: #1b1d21; --fg: #e8e6e1; --muted: #9a978f; --line: #2c2f35; --accent: #e0754a;
  --cmd: #a9c7ee; --cmd-bg: #1b2a40; --user: #c9b3ee; --user-bg: #2b2140; --auto: #b7bbc4; --auto-bg: #262930; --agent: #8fd9c6; --agent-bg: #143530;
  --term-bg: #0d0e10; color-scheme: dark } }
:root[data-theme="dark"] {
  --bg: #121315; --panel: #1b1d21; --fg: #e8e6e1; --muted: #9a978f; --line: #2c2f35; --accent: #e0754a;
  --cmd: #a9c7ee; --cmd-bg: #1b2a40; --user: #c9b3ee; --user-bg: #2b2140; --auto: #b7bbc4; --auto-bg: #262930; --agent: #8fd9c6; --agent-bg: #143530;
  --term-bg: #0d0e10; color-scheme: dark }
body { background: var(--bg); color: var(--fg); font-family: var(--sans); font-size: 14px; line-height: 1.5;
  padding-block: 24px 48px; padding-left: max(16px, env(safe-area-inset-left, 0px)); padding-right: max(16px, env(safe-area-inset-right, 0px)); }
main { max-width: 1100px; margin: 0 auto; display: grid; gap: 12px; }
h1 { font-size: 20px; font-weight: 600; margin: 0; text-wrap: balance; }
h2 { font-size: 15px; font-weight: 600; margin: 0; display: flex; flex-wrap: wrap; gap: 4px 10px; align-items: baseline; }
h2 .sub { font-size: 12px; font-weight: 400; color: var(--muted); }
.side { display: grid; gap: 10px; margin-top: 14px; padding-top: 14px; border-top: 1px solid var(--line); scroll-margin-top: 12px; }
.glance { display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px; }
@media (max-width: 960px) { .glance { grid-template-columns: 1fr 1fr; } }
@media (max-width: 640px) { .glance { grid-template-columns: 1fr; } }
.rm-status { display: inline-block; font: 600 10px/1 var(--sans); text-transform: uppercase; letter-spacing: .06em; padding: 4px 7px; border-radius: 999px; border: 1px solid; white-space: nowrap; }
.s-building { color: var(--agent); border-color: var(--agent); background: var(--agent-bg); }
.s-built { color: var(--cmd); border-color: var(--cmd); background: var(--cmd-bg); }
.s-proposed { color: var(--accent); border-color: var(--accent); border-style: dashed; }
.s-idea { color: var(--muted); border-color: var(--muted); border-style: dotted; }
.rm-chip { display: inline-block; font: 500 12px/1 var(--sans); padding: 5px 9px; border-radius: 4px; border: 1px solid; white-space: nowrap; }
.horizon { font-size: 13px; font-weight: 400; color: var(--muted); margin: 10px 0 0; display: flex; gap: 8px; align-items: center; }
.rm-title { font-size: 15px; } .rm-title code { font-size: 13px; }
.side-tag { font-size: 11px; color: var(--muted); text-transform: uppercase; letter-spacing: .05em; }
.term.mock { position: relative; border: 1px dashed var(--term-dim); margin: 8px 0 0 30px; border-radius: 6px; padding-top: 22px; }
.term.mock::before { content: "mock-up · not recorded output"; position: absolute; top: 6px; right: 10px; color: var(--term-dim); font-size: 10px; font-style: italic; }
.term .tag { color: var(--accent); font-style: italic; margin-left: 14px; text-decoration: none; }
.menu-grow .term.mock { margin-left: 0; }
.rm-meta { display: grid; grid-template-columns: max-content 1fr; gap: 4px 12px; margin: 8px 0 0 30px; font-size: 13px; max-width: 90ch; }
.rm-meta dt { color: var(--muted); text-transform: uppercase; font-size: 11px; letter-spacing: .05em; padding-top: 2px; } .rm-meta dd { margin: 0; min-width: 0; }
.rm-meta .ask { color: var(--accent); }
@media (max-width: 640px) { .term.mock, .rm-meta { margin-left: 0; } .rm-meta { grid-template-columns: 1fr; } }
.card { display: grid; gap: 8px; align-content: start; background: var(--panel); border: 1px solid var(--line); border-radius: 8px; padding: 12px 14px; color: inherit; text-decoration: none; min-width: 0; }
.card:hover { border-color: var(--accent); }
.card .head b { font-size: 15px; } .card .head .sub { font-size: 12px; color: var(--muted); }
.card .chain { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; }
.card p { margin: 0; color: var(--muted); font-size: 13px; }
.opt.untaken { border-style: dashed; color: var(--muted); } .opt.untaken::before { content: "○ "; }
.intro { margin: 0; color: var(--muted); max-width: 90ch; }
.mermaid { display: flex; justify-content: center; }
code { font-family: var(--mono); font-size: 12px; background: var(--auto-bg); padding: 1px 4px; border-radius: 3px; }
.top { display: flex; flex-wrap: wrap; gap: 6px 20px; align-items: baseline; }
.muted { color: var(--muted); }
.legend { display: flex; flex-wrap: wrap; gap: 6px 14px; align-items: center; color: var(--muted); font-size: 12px; margin: 0; }
.panel { background: var(--panel); border: 1px solid var(--line); border-radius: 8px; padding: 12px; min-width: 0; overflow-x: auto; }
.mermaid { background: #fff; border-radius: 6px; padding: 6px; margin: 0; }
.chip { display: inline-flex; align-items: center; gap: 6px; font: 500 12px/1 var(--sans); padding: 5px 9px; border-radius: 999px; white-space: nowrap; }
.chip.k-cmd { background: var(--cmd-bg); color: var(--cmd); font-family: var(--mono); border-radius: 4px; }
.chip.k-user { background: var(--user-bg); color: var(--user); border-radius: 4px; font-weight: 600; }
.chip.k-user::before { content: "?"; font-weight: 700; opacity: .7; }
.chip.k-auto { background: var(--auto-bg); color: var(--auto); }
.chip.k-agent { background: var(--agent-bg); color: var(--agent); }
.chip.k-agent::before { content: "◆"; font-size: 9px; opacity: .7; }
.state { font-size: 11px; color: var(--accent); font-style: italic; }
.steps { display: grid; gap: 4px; }
.step { background: var(--panel); border: 1px solid var(--line); border-radius: 6px; min-width: 0; scroll-margin-top: 12px; }
.step summary { list-style: none; cursor: pointer; display: grid; grid-template-columns: minmax(140px, max-content) 72px 1fr; gap: 10px; align-items: center; padding: 7px 12px; }
.step summary::-webkit-details-marker { display: none; }
.step .who { font-size: 11px; color: var(--muted); text-transform: uppercase; letter-spacing: .05em; }
.step .what { min-width: 0; }
.step[open] summary { border-bottom: 1px solid var(--line); }
.term { margin: 0; background: var(--term-bg); color: var(--term-fg); font: 12px/1.35 var(--mono); padding: 10px 12px; border-radius: 0 0 6px 6px; overflow-x: auto; white-space: normal; }
.term div { white-space: pre; min-height: 1.35em; }
.term .cmd { color: #fff; font-weight: 500; } .term .keys { color: #f0c674; } .term .dim { color: var(--term-dim); font-style: italic; }
.path, .others, .branches { list-style: none; margin: 0; padding: 0; }
.path, .others { display: grid; gap: 8px; }
.path > .step, .others > .step { background: var(--panel); border: 1px solid var(--line); border-radius: 8px; padding: 10px 14px 10px; min-width: 0; scroll-margin-top: 12px; }
.head { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.num { display: inline-grid; place-items: center; width: 22px; height: 22px; border-radius: 50%; background: var(--fg); color: var(--bg); font: 600 12px var(--sans); }
.start { font-weight: 600; }
.entries { list-style: none; margin: 8px 0 0 30px; padding: 0; display: grid; gap: 10px; }
.small { font-size: 12px; }
.head .who { font-size: 11px; color: var(--muted); text-transform: uppercase; letter-spacing: .05em; }
.head .then { font-size: 12px; color: var(--muted); display: inline-flex; align-items: center; gap: 4px; }
.what { margin: 6px 0 0 30px; max-width: 80ch; }
.branches { margin: 6px 0 0 30px; display: grid; gap: 4px; border-left: 2px solid var(--line); padding-left: 10px; }
.branches li { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; font-size: 13px; }
.branches .branches { margin-left: 0; width: 100%; }
.opt { display: inline-block; font-size: 12px; padding: 3px 8px; border-radius: 4px; border: 1px solid var(--user); color: var(--user); }
.opt::before { content: "● "; font-size: 9px; }
.arrow { color: var(--muted); font-size: 12px; } .or { color: var(--muted); font-size: 12px; }
.done { font-size: 12px; color: var(--muted); } .done::before { content: "■ "; font-size: 9px; }
a.rejoin { font-size: 12px; color: var(--accent); }
a.chip { text-decoration: none; }
.step details { margin: 8px 0 0 30px; } .step summary { cursor: pointer; font-size: 12px; color: var(--muted); }
.step details .term { margin-top: 6px; border-radius: 6px; }
.diagram { margin-top: 10px; } .diagram > summary { cursor: pointer; color: var(--muted); font-size: 13px; }
.diagram .panel { margin-top: 8px; }
</style>
<main>
<div class="top"><h1>Fingerprint CLI journey</h1><span class="muted">every screen the customer can meet · real output from run ${esc(label)} · ${esc(when)}</span></div>
<p class="legend"><span class="chip k-cmd">$ command</span> you run <span class="chip k-user">prompt</span> you answer <span class="chip k-auto">step</span> the CLI does on its own <span class="chip k-agent">agent</span> the LLM edits your code · <span class="opt">answer</span> what you pick <span class="opt untaken">option</span> offered, not followed in these runs · <span class="state">situation</span> what the CLI finds · the numbered steps are the usual path, indented lines are the other ways it can go</p>
<div class="glance">
<a class="card" href="#onboarding"><div class="head"><b>Onboarding</b><span class="sub">agentic · <code>fingerprint</code> · <code>integrate</code></span></div>
<div class="chain"><span class="chip k-user">Sign in if needed</span><span class="arrow">→</span><span class="chip k-auto">Analyze project</span><span class="arrow">→</span><span class="chip k-auto">Get Started progress</span><span class="arrow">→</span><span class="chip k-agent">Agent does the next step</span><span class="arrow">→</span><span class="chip k-user">What's next?</span><span class="arrow">↻</span></div>
<p>Works on the repo as it is now; every run audits what is done and offers only the remaining steps.</p></a>
<a class="card" href="#commands"><div class="head"><b>Commands</b><span class="sub">deterministic</span></div>
<div class="chain">${[...graph.nodes.values()].filter((n) => n.kind === 'cmd' && !isOnboardingEntry(n.key)).map((n) => n.key.split(' ')[1]).filter((v, i, a) => a.indexOf(v) === i).map((c) => `<span class="chip k-cmd">${esc(c)}</span>`).join('')}</div>
<p>One screen each, the same for everyone in the same state. No agent.</p></a>
<a class="card" href="#roadmap"><div class="head"><b>Roadmap</b><span class="sub">to discuss · ${ROADMAP.length} directions</span></div>
<div class="chain">${ROADMAP.map((r) => `<span class="rm-chip s-${r.status}">${codeify(r.title)}</span>`).join('')}</div>
<p>Where each would plug into the journey, how its screen could look, and the question to settle. Nothing here is in a spec yet.</p></a>
</div>
<section class="side" id="onboarding">
<h2>Onboarding <span class="sub">agentic · <code>fingerprint</code> or <code>fingerprint integrate</code></span></h2>
<p class="intro">Runs the Get Started skill against the repo as it is right now: the CLI audits what is already done, completes the next step with the agent, then asks what's next. The frame (analysis, keys, prompts, menus) is the CLI's and fixed; what the agent writes depends on the repo. New onboarding steps, such as use-case based ones, appear as further <em>What's next?</em> options.</p>
<section class="panel"><pre class="mermaid">
${renderMermaid(graph, order.filter((n) => n.kind === 'cmd' && isOnboardingEntry(n.key)), drawn)}
</pre></section>
<ol class="path">
${path.map((k, i) => renderStepRow(graph, k, i, stepOf, entries)).join('\n')}
</ol>
</section>
<section class="side" id="commands">
<h2>Commands <span class="sub">deterministic · same output for everyone in the same state</span></h2>
<p class="intro">One screen each, no agent. Signed out, a command that needs the workspace offers to sign you in first, then continues as if you had been signed in.</p>
${renderCommands(graph, stepOf)}
</section>
<section class="side" id="roadmap">
<h2>Roadmap <span class="sub">potential directions · for discussion · ${Object.entries(STATUS).map(([s, v]) => `<span class="rm-status s-${s}">${v.label}</span> ${esc(v.note)}`).join(' · ')}</span></h2>
<p class="intro">Each direction is anchored to the step it would extend. The screens are mock-ups of how it could look, not recorded output. Adopting one starts by writing the spec named under it: the spec is the design, the CLI then follows. Edit <code>lib/roadmap.mjs</code> to add, reorder or retire a direction.</p>
${renderRoadmap(graph, stepOf)}
</section>

</main>
${mermaidScript ? '<script>mermaid.initialize({ startOnLoad: true, securityLevel: "loose", flowchart: { htmlLabels: true, curve: "basis" } })</script>' : ''}
`
}
