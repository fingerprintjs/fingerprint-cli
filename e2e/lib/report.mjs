// One self-contained HTML page per run: the journey map on top (every node the run passed through,
// pass/fail at a glance), then each journey with its full terminal session underneath, expected
// against actual, cut into nodes. Opens from the file system; no network needed.
import { ELLIPSIS } from './spec.mjs'
import { lineNode, nodeById } from './journey.mjs'

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]))

// Merge every journey's node sequence into one tree, so shared prefixes (integrate → analyze → …)
// show once with the journeys that fork off them.
function buildTree(results) {
  const root = { children: new Map() }
  for (const r of results) {
    let at = root
    for (const n of r.journey) {
      if (n.detour) continue
      const key = n.cmd ?? (n.answer !== undefined ? `${n.id}=${n.answer}` : n.id)
      if (!at.children.has(key)) at.children.set(key, { id: n.id, label: n.label, question: n.question, options: n.options, answer: n.answer, specs: [], fails: 0, children: new Map() })
      at = at.children.get(key)
      at.specs.push(r.name)
      if (!n.ok) at.fails++
    }
  }
  return root
}

const kindOf = (id) => (nodeById(id)?.cmd || !nodeById(id) ? 'cmd' : nodeById(id)?.kind ?? 'auto')
// A prompt chip reads "question → answer"; its tooltip lists every option the CLI offered.
const chipText = (n) => n.question
  ? `<span class="q">${esc(n.question)}</span>${n.answer !== undefined ? `<span class="ans">${esc(n.answer)}</span>` : ''}`
  : esc(n.label)
const chipTitle = (n) => (n.question ? `${n.question}\n${(n.options ?? []).map((o) => `${o === n.answer ? '●' : '○'} ${o}`).join('\n')}` : '')
const chip = (k) => `<button class="chip ${k.fails ? 'bad' : 'good'} k-${kindOf(k.id)}" data-node="${esc(k.id)}" title="${esc(chipTitle(k) || k.specs.join('\n'))}">${chipText(k)}<span class="n">${k.specs.length}${k.fails ? ` · ${k.fails} ✖` : ''}</span></button>`

// Every prompt the CLI asked across the run: its options and how many journeys picked each.
function renderPrompts(results) {
  const prompts = new Map()
  for (const r of results) for (const n of r.journey) {
    if (!n.question) continue
    const p = prompts.get(n.question) ?? prompts.set(n.question, { id: n.id, options: new Map() }).get(n.question)
    for (const o of n.options ?? []) if (!p.options.has(o)) p.options.set(o, { n: 0, fails: 0 })
    if (n.answer !== undefined) {
      const o = p.options.get(n.answer) ?? p.options.set(n.answer, { n: 0, fails: 0 }).get(n.answer)
      o.n++; if (!n.ok) o.fails++
    }
  }
  if (!prompts.size) return ''
  return `<section class="panel"><h2>What the user is asked</h2><table class="prompts"><tbody>${[...prompts].map(([q, p]) => `<tr><th><span class="chip good k-user" data-node="${esc(p.id)}">${esc(q)}</span></th><td>${[...p.options].map(([o, c]) => `<span class="opt ${c.n ? 'chosen' : ''} ${c.fails ? 'bad' : ''}">${esc(o)}<span class="n">${c.n ? `${c.n}${c.fails ? ` · ${c.fails} ✖` : ''}` : 'never'}</span></span>`).join('')}</td></tr>`).join('')}</tbody></table></section>`
}

// A chain of single children reads as one row (integrate → analyze → env-vars …); only a fork
// opens a nested list, one row per branch.
function renderTree(node) {
  const kids = [...node.children.values()]
  if (!kids.length) return ''
  return `<ul>${kids.map((k) => {
    const row = [chip(k)]
    let at = k
    while (at.children.size === 1) { at = at.children.values().next().value; row.push(`<span class="arrow">→</span>`, chip(at)) }
    return `<li><div class="row">${row.join('')}</div>${renderTree(at)}</li>`
  }).join('')}</ul>`
}

function renderBlock(b) {
  const out = [`<div class="cmd">$ fingerprint ${esc(b.args.join(' '))}${b.exit ? `  <span class="exit"># exit ${b.exit}</span>` : ''}</div>`]
  b.segments.forEach((ops, i) => {
    if (i > 0) out.push(`<div class="keys"><i>you</i>&gt; ${esc(b.inputs[i - 1] ?? '')}</div>`)
    let absorbed = null
    for (const o of ops) {
      const text = o.exp ?? o.act ?? ''
      const id = lineNode(text)
      if (id) out.push(`<div class="node-mark">${esc(nodeById(id)?.label ?? id)}</div>`)
      if (o.op === '…') {
        if (absorbed !== o.idx) { out.push(`<div class="ell">${ELLIPSIS}</div>`); absorbed = o.idx }
        if (o.act !== undefined) out.push(`<div class="abs"><i></i>${esc(o.act)}</div>`)
        continue
      }
      absorbed = null
      if (o.op === ' ') out.push(`<div class="m"><i></i>${esc(o.exp)}</div>`)
      else if (o.op === '-') out.push(`<div class="del"><i>design</i>${esc(o.exp)}</div>`)
      else out.push(`<div class="ins"><i>cli</i>${esc(o.act)}</div>`)
    }
  })
  if (b.actualExit !== b.exit) out.push(`<div class="del"><i>design</i># exit ${b.exit}</div><div class="ins"><i>cli</i># exit ${b.actualExit}</div>`)
  for (const n of b.notes ?? []) out.push(`<div class="ins"><i>e2e</i>${esc(n)}</div>`)
  return out.join('')
}

function renderJourneyCard(r) {
  const broke = r.journey.find((n) => !n.ok)
  const chips = r.journey.map((n) => `<span class="chip ${n.detour ? 'detour' : n.ok ? 'good' : 'bad'} k-${kindOf(n.id)}" data-node="${esc(n.id)}" title="${esc(n.detour ? 'the CLI showed this screen; the design did not ask for it' : chipTitle(n))}">${chipText(n)}</span>`).join('<span class="arrow">→</span>')
  const nodes = r.journey.map((n) => n.id).join(' ')
  return `<details class="journey ${r.ok ? 'ok' : 'fail'}" data-nodes="${esc(nodes)}" data-name="${esc(r.name)}" ${r.ok ? '' : 'open'}>
<summary>
  <span class="dot"></span>
  <span class="name">${esc(r.name)}</span>
  <span class="meta">${esc(r.mode)} · ${esc(r.seconds)}s${broke ? ` · broke at <b>${esc(broke.label)}</b>` : ''}</span>
  <span class="title">${esc(r.title)}</span>
  <span class="chips">${chips}</span>
</summary>
<pre class="term">${r.error ? `<div class="ins"><i>e2e</i>${esc(r.error)}</div>` : r.blocks.map(renderBlock).join('')}</pre>
</details>`
}

// The page as a file on disk (the Artifact tool adds this skeleton itself when publishing the fragment).
export const standalone = (fragment) =>
  `<!doctype html>\n<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><style>body{margin:0;font:14px system-ui}[hidden]{display:none!important}</style></head><body>\n${fragment}\n</body></html>\n`

// The two sides of the CLI. Specs live under specs/commands and specs/onboarding; older runs are
// placed by the command they start with.
const SIDES = [
  ['onboarding', 'Onboarding', 'agentic · the Get Started skill on the repo as it is · CLI-owned lines matched, agent edits checked by file'],
  ['commands', 'Commands', 'deterministic · same output for everyone in the same state · matched exactly'],
]
const sideOf = (r) => (r.name.startsWith('onboarding/') || (!r.name.startsWith('commands/') && ['welcome', 'integrate'].includes(r.journey?.[0]?.id)) ? 'onboarding' : 'commands')

export function renderReport({ label, cli, when, results, selection }) {
  const passed = results.filter((r) => r.ok).length
  return `<title>CLI Journeys</title>
<meta name="claude:viewport-fit-sides" content="cover">
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=IBM+Plex+Sans:wght@400;500;600&family=IBM+Plex+Mono:wght@400;500&display=swap">
<style>
/* Layout: a summary band (run facts + journey map), then one card per journey that opens into its terminal. */
:root {
  --bg: #f7f6f3; --panel: #ffffff; --fg: #1d1c1a; --muted: #6b6861; --line: #e2dfd8;
  --accent: #b5471f; --good: #2f7d4f; --good-bg: #e4f2e9; --bad: #b3261e; --bad-bg: #fbe7e5;
  --term-bg: #15171b; --term-fg: #d7dae0; --term-dim: #6f7580; --term-del: #4a1f1f; --term-ins: #1d3a2a; --term-mark: #8aa2c8;
  --sans: "IBM Plex Sans", system-ui, -apple-system, "Segoe UI", sans-serif;
  --mono: "IBM Plex Mono", ui-monospace, Menlo, Consolas, monospace;
}
@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) {
  --bg: #121315; --panel: #1b1d21; --fg: #e8e6e1; --muted: #9a978f; --line: #2c2f35;
  --accent: #e0754a; --good: #6fcf97; --good-bg: #16301f; --bad: #f28b82; --bad-bg: #3a1a18;
  --term-bg: #0d0e10; --term-fg: #d7dae0; --term-dim: #5c616b; --term-del: #4a1f1f; --term-ins: #1d3a2a; --term-mark: #7f97bf; color-scheme: dark } }
:root[data-theme="dark"] {
  --bg: #121315; --panel: #1b1d21; --fg: #e8e6e1; --muted: #9a978f; --line: #2c2f35;
  --accent: #e0754a; --good: #6fcf97; --good-bg: #16301f; --bad: #f28b82; --bad-bg: #3a1a18;
  --term-bg: #0d0e10; --term-fg: #d7dae0; --term-dim: #5c616b; --term-del: #4a1f1f; --term-ins: #1d3a2a; --term-mark: #7f97bf; color-scheme: dark }
body { background: var(--bg); color: var(--fg); font-family: var(--sans); font-size: 14px; line-height: 1.45;
  padding-block: 24px 48px; padding-left: max(16px, env(safe-area-inset-left, 0px)); padding-right: max(16px, env(safe-area-inset-right, 0px)); }
main { max-width: 1200px; margin: 0 auto; display: grid; gap: 20px; }
h1 { font-size: 20px; font-weight: 600; margin: 0; text-wrap: balance; }
h2 { font-size: 12px; font-weight: 600; letter-spacing: .06em; text-transform: uppercase; color: var(--muted); margin: 0 0 10px; display: flex; flex-wrap: wrap; gap: 4px 10px; align-items: baseline; }
h2 .sub { font-weight: 400; letter-spacing: 0; text-transform: none; }
h2 .score { margin-left: auto; letter-spacing: 0; font-variant-numeric: tabular-nums; } .score.good { color: var(--good); } .score.bad { color: var(--bad); }
header { display: flex; flex-wrap: wrap; gap: 6px 20px; align-items: baseline; }
header .facts { color: var(--muted); font-variant-numeric: tabular-nums; }
header .score { font-weight: 600; } header .score.bad { color: var(--bad); } header .score.good { color: var(--good); }
.panel { background: var(--panel); border: 1px solid var(--line); border-radius: 8px; padding: 14px 16px; min-width: 0; }
.selection { color: var(--muted); font-size: 13px; margin: 0; }
.map ul { list-style: none; margin: 0; padding: 0 0 0 18px; border-left: 1px solid var(--line); }
.map > ul { padding-left: 0; border: 0; }
.map li { margin: 6px 0; }
.map .row { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; }
.chip { display: inline-flex; align-items: center; gap: 6px; font: 500 12px/1 var(--sans); padding: 5px 9px; border-radius: 999px; border: 1px solid transparent; cursor: default; white-space: nowrap; }
.chip.good { background: var(--good-bg); color: var(--good); } .chip.bad { background: var(--bad-bg); color: var(--bad); }
.chip.detour { background: transparent; color: var(--bad); border: 1px dashed var(--bad); }
/* kind = shape: a decision is a square-cornered, bordered tag; an automatic step a plain pill; the agent a pill with a diamond. */
.chip.k-user { border-radius: 4px; border-color: currentColor; font-weight: 600; }
.chip.k-user::before { content: "?"; font-weight: 700; opacity: .7; }
.chip.k-cmd { border-radius: 4px; border-color: currentColor; font-weight: 600; }
.chip.k-cmd::before { content: "$"; font-weight: 700; opacity: .7; }
.chip.k-auto { opacity: .85; }
.chip.k-agent::before { content: "◆"; font-size: 9px; opacity: .7; }
.chip .q { max-width: 46ch; overflow: hidden; text-overflow: ellipsis; }
.chip .ans { font-weight: 500; opacity: .9; }
.chip .ans::before { content: "→ "; opacity: .6; }
.prompts { border-collapse: collapse; width: 100%; }
.prompts th { text-align: left; font-weight: 500; padding: 6px 12px 6px 0; vertical-align: top; white-space: nowrap; }
.prompts td { padding: 6px 0; display: flex; flex-wrap: wrap; gap: 6px; }
.prompts tr + tr th, .prompts tr + tr td { border-top: 1px solid var(--line); }
.opt { display: inline-flex; gap: 6px; align-items: center; font-size: 12px; padding: 4px 9px; border-radius: 999px; border: 1px solid var(--line); color: var(--muted); }
.opt.chosen { color: var(--fg); border-color: var(--good); } .opt.bad { border-color: var(--bad); }
.opt .n { opacity: .7; font-variant-numeric: tabular-nums; }
@media (max-width: 640px) { .prompts tr { display: grid; } .prompts th { white-space: normal; } }
.legend { margin: 0 0 10px; color: var(--muted); font-size: 12px; display: flex; flex-wrap: wrap; gap: 6px 10px; align-items: center; }
.legend .chip { cursor: default; }
.chip .n { font-weight: 400; opacity: .8; font-variant-numeric: tabular-nums; }
button.chip { cursor: pointer; } button.chip:hover, button.chip:focus-visible { border-color: currentColor; outline: none; } button.chip.active { border-color: currentColor; box-shadow: 0 0 0 2px var(--panel), 0 0 0 3px currentColor; }
.filter { display: flex; flex-wrap: wrap; gap: 8px 12px; align-items: center; color: var(--muted); font-size: 13px; }
.filter input { font: inherit; padding: 5px 8px; border: 1px solid var(--line); border-radius: 6px; background: var(--bg); color: var(--fg); min-width: 200px; }
.filter button { font: inherit; font-size: 12px; padding: 4px 8px; border: 1px solid var(--line); border-radius: 6px; background: transparent; color: var(--fg); cursor: pointer; }
.journeys { display: grid; gap: 10px; }
.journey { background: var(--panel); border: 1px solid var(--line); border-radius: 8px; min-width: 0; }
.journey[hidden] { display: none; }
.journey summary { list-style: none; display: grid; grid-template-columns: 12px minmax(160px, auto) 1fr; gap: 4px 12px; align-items: baseline; padding: 10px 14px; cursor: pointer; }
.journey summary::-webkit-details-marker { display: none; }
.journey .dot { width: 10px; height: 10px; border-radius: 50%; background: var(--good); align-self: center; }
.journey.fail .dot { background: var(--bad); }
.journey .name { font-family: var(--mono); font-weight: 500; }
.journey .meta { color: var(--muted); font-size: 12px; } .journey .meta b { color: var(--bad); font-weight: 600; }
.journey .title { grid-column: 2 / -1; color: var(--muted); }
.journey .chips { grid-column: 2 / -1; display: flex; flex-wrap: wrap; align-items: center; gap: 4px; }
.journey .chips .chip { padding: 3px 8px; font-size: 11px; }
.arrow { color: var(--muted); font-size: 11px; padding: 0 2px; }
.term { margin: 0; border-top: 1px solid var(--line); background: var(--term-bg); color: var(--term-fg); font: 12px/1.35 var(--mono); padding: 10px 12px; overflow-x: auto; border-radius: 0 0 8px 8px; white-space: normal; }
.term div { white-space: pre; min-height: 1.35em; }
.term .cmd { color: #fff; font-weight: 500; margin-top: 6px; } .term .cmd:first-child { margin-top: 0; } .term .exit { color: var(--term-dim); font-weight: 400; }
.term .keys { color: #f0c674; } .term .keys::before { content: ""; }
.term .node-mark { color: var(--term-mark); font-size: 10px; letter-spacing: .08em; text-transform: uppercase; margin-top: 5px; border-top: 1px solid var(--term-del); border-color: #2a2d33; padding-top: 3px; }
.term .ell, .term .abs { color: var(--term-dim); }
.term .del { background: var(--term-del); color: #f6b3ad; } .term .ins { background: var(--term-ins); color: #a8e6bf; }
.term i { display: inline-block; width: 6.5ch; font-style: normal; font-size: 9.5px; letter-spacing: .06em; text-transform: uppercase; opacity: .7; }
@media (max-width: 640px) { .journey summary { grid-template-columns: 12px 1fr; } .journey .meta { grid-column: 2; } }
@media (prefers-reduced-motion: no-preference) { .journey { transition: border-color .15s; } }
</style>
<main>
<header>
  <h1>CLI journeys · ${esc(label)}</h1>
  <span class="facts">${esc(cli)} · ${esc(when)}</span>
  <span class="score ${passed === results.length ? 'good' : 'bad'}">${passed}/${results.length} journeys completed</span>
</header>
<p class="legend"><span class="chip good k-cmd">you run</span> the command as typed <span class="chip good k-user">you decide</span> a prompt, the browser <span class="chip good k-auto">CLI does it</span> analysis, keys, env files, installs <span class="chip good k-agent">agent does it</span> the LLM edits code${selection ? ` · ${esc(selection)}` : ''}</p>
${SIDES.map(([side, title, sub]) => {
    const rs = results.filter((r) => sideOf(r) === side)
    if (!rs.length) return ''
    const ok = rs.filter((r) => r.ok).length
    return `<section class="panel map">
  <h2>${title} <span class="sub">${sub}</span><span class="score ${ok === rs.length ? 'good' : 'bad'}">${ok}/${rs.length}</span></h2>
  ${renderTree(buildTree(rs))}
</section>`
  }).join('\n')}
${renderPrompts(results)}
<section class="panel">
  <h2>Journeys</h2>
  <div class="filter">
    <input id="q" type="search" placeholder="filter by name or node…" aria-label="filter journeys">
    <button type="button" id="failing">failing only</button>
    <button type="button" id="expand">expand all</button>
    <button type="button" id="collapse">collapse all</button>
    <span id="count"></span>
  </div>
</section>
<section class="journeys" id="journeys">
${results.map(renderJourneyCard).join('\n')}
</section>
</main>
<script>
(() => {
  const cards = [...document.querySelectorAll('.journey')]
  const q = document.getElementById('q'), count = document.getElementById('count')
  let node = null, failing = false
  const apply = () => {
    const text = q.value.trim().toLowerCase()
    let shown = 0
    for (const c of cards) {
      const hay = (c.dataset.name + ' ' + c.dataset.nodes).toLowerCase()
      const ok = (!node || c.dataset.nodes.split(' ').includes(node)) && (!failing || c.classList.contains('fail')) && (!text || hay.includes(text))
      c.hidden = !ok; if (ok) shown++
    }
    count.textContent = shown === cards.length ? cards.length + ' journeys' : shown + ' of ' + cards.length + ' journeys'
    document.querySelectorAll('button.chip').forEach((b) => b.classList.toggle('active', b.dataset.node === node))
  }
  document.querySelectorAll('button.chip').forEach((b) => b.addEventListener('click', () => { node = node === b.dataset.node ? null : b.dataset.node; apply() }))
  document.getElementById('failing').addEventListener('click', (e) => { failing = !failing; e.target.textContent = failing ? 'all journeys' : 'failing only'; apply() })
  document.getElementById('expand').addEventListener('click', () => cards.forEach((c) => { c.open = true }))
  document.getElementById('collapse').addEventListener('click', () => cards.forEach((c) => { c.open = false }))
  q.addEventListener('input', apply)
  apply()
})()
</script>
`
}
