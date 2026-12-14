// The journey map. A journey is the sequence of nodes a user passes through in one spec; a node is a
// screen the CLI owns, recognised from the line that opens it. Specs never declare nodes — the CLI's
// own output does — so the map stays true to what the CLI shows, and adding a node is one row here.
//
// Each node also names the CLI source it comes from (`src`), so a change in fingerprint-cli can be
// mapped to the journeys it touches: `e2e run --changed` and `e2e run --touching <node>`.
//
// `kind` says who drives the step: `user` (a command typed, a prompt answered, a browser finished),
// `auto` (the CLI does it on its own: analysis, keys, env files, installs), `agent` (the LLM edits code).
import { ELLIPSIS } from './spec.mjs'

const AUTH = ['src/auth/', 'src/commands/auth.ts', 'src/utils/session.ts']
const INTEGRATE = ['src/commands/integrate.ts']
const WIZARD = ['src/wizard/runner.ts', 'src/wizard/llm.ts', 'src/wizard/skills.ts', 'src/wizard/spinner.ts']
const KEYS = ['src/commands/keys.ts', 'src/api/keys.ts']
const SUBDOMAIN = ['src/wizard/subdomain-step.ts', 'src/wizard/subdomain-setups.ts', 'src/commands/subdomains.ts', 'src/api/subdomains.ts', 'src/utils/dns-records.ts', 'src/utils/domain-connect.ts']

// Files every journey depends on: a change here selects every spec.
export const SHARED_SRC = ['src/index.ts', 'src/wizard/log.ts', 'src/utils/', 'src/config/', 'src/errors.ts', 'src/api/management.ts', 'src/analytics/']

export const NODES = [
  // Entry points: which command the `$ fingerprint …` line runs.
  { id: 'welcome', kind: 'user', label: 'Welcome screen', cmd: (a) => a.length === 0, src: ['src/index.ts'], what: 'Prints the banner and the command list, then runs the guided setup (the same flow as `integrate`).' },
  { id: 'help', kind: 'user', label: 'Help', cmd: (a) => a.includes('--help') || a.includes('-h') || a[0] === 'help', src: ['src/index.ts'], what: 'Lists every command and flag.' },
  { id: 'version', kind: 'user', label: 'Version', cmd: (a) => a.includes('--version') || a.includes('-v'), src: ['src/version.ts', 'src/index.ts'], what: 'Prints the package version.' },
  { id: 'login', kind: 'user', label: 'login', cmd: (a) => a[0] === 'login', src: AUTH, what: 'Signs you in. A stored session is reused; otherwise the browser sign-in opens. Afterwards it continues into `integrate`.' },
  { id: 'logout', kind: 'user', label: 'logout', cmd: (a) => a[0] === 'logout', src: AUTH, what: 'Deletes the stored session on this machine. The CLI API key stays in the workspace.' },
  { id: 'whoami', kind: 'user', label: 'whoami', cmd: (a) => a[0] === 'whoami', src: AUTH, what: 'Shows the workspace, region and email of the stored session.' },
  { id: 'keys', kind: 'user', label: 'keys', cmd: (a) => a[0] === 'keys', src: KEYS, what: 'Prints an API key of the signed-in workspace: `public` for the browser agent, `secret` for server-side verification.' },
  { id: 'subdomains', kind: 'user', label: 'subdomains', cmd: (a) => a[0] === 'subdomains', src: SUBDOMAIN, what: 'Manages the custom subdomains of the workspace.' },
  { id: 'integrate', kind: 'user', label: 'integrate', cmd: (a) => a[0] === 'integrate', src: INTEGRATE, what: 'Adds Fingerprint to the repo in the current directory, one Get Started step at a time. `--analyze` only reports the stack; `--yes` skips the questions.' },

  // Screens, in the order a user meets them. `start` is the line that opens the screen.
  { id: 'sign-in-offer', kind: 'user', label: 'Offer to sign in', start: /^\? (You’re not signed in|Your session expired)\. Sign in now\?/, src: AUTH, what: 'No usable session (none stored, or it expired and cannot be refreshed). The CLI offers to sign in before going on; declining stops the command.' },
  { id: 'account-question', kind: 'user', label: 'Have an account?', start: /^\? Do you already have a Fingerprint account\?/, src: AUTH, what: 'Asks whether you already have a Fingerprint account, to open either the log-in or the sign-up page.' },
  { id: 'browser-sign-in', kind: 'user', label: 'Browser sign-in', start: /^◇ Sign in$/, src: AUTH, what: 'Opens the dashboard sign-in in your browser and waits for the redirect back to the CLI on localhost.' },
  { id: 'browser-sign-up', kind: 'user', label: 'Browser sign-up', start: /^◇ Sign up$/, src: AUTH, what: 'Opens the dashboard sign-up in your browser; after the confirmation e-mail and setup it comes back to the CLI.' },
  { id: 'signed-in', kind: 'auto', label: 'Signed in', start: /^✔ Signed in workspace /, src: AUTH, what: 'The session is stored (`~/.config/fingerprint/auth.json`) and the workspace is printed. After `login` the guided setup starts right away.' },
  { id: 'not-logged-in', kind: 'auto', label: 'Not logged in', start: /^Not logged in\. Run: fingerprint login$/, src: AUTH, what: 'Nothing is stored for this machine; the command stops and points to `fingerprint login`.' },
  { id: 'logged-out', kind: 'auto', label: 'Logged out', start: /^│ Logged out\./, src: AUTH, what: 'Confirms the session was removed.' },
  { id: 'cannot-start', kind: 'auto', label: 'Can’t start', start: /^▲ Can’t start the integration$/, src: INTEGRATE, what: 'Integration provisions API keys, so it needs a live session. Without one it explains and exits with code 1.' },
  { id: 'analyze', kind: 'auto', label: 'Analyze project', start: /^◇ Analyzing project$/, src: ['src/wizard/detect.ts'], what: "Scans the repo: layout (single app or monorepo), each app's language, package manager and framework, and which skills apply. Needs no sign-in." },
  { id: 'no-app', kind: 'auto', label: 'No supported app', start: /^▲ No supported app to integrate$/, src: INTEGRATE, what: 'No frontend or backend framework the CLI can wire up was found. It suggests `--path <dir>` and the docs.' },
  { id: 'env-vars', kind: 'auto', label: 'Environment variables', start: /^◇ Set up environment variables$/, src: ['src/wizard/provision.ts', 'src/wizard/runner.ts'], what: 'Provisions the API key this step needs in your workspace (a public key for the frontend, a secret key for the backend), writes it and the region to `.env`, and adds `.env` to `.gitignore`.' },
  { id: 'progress', kind: 'auto', label: 'Get Started progress', start: /^◇ Get Started progress$/, src: ['src/wizard/runner.ts'], what: 'Fingerprint is already in this repo: the CLI says which Get Started steps are done and what remains, then asks what to do next instead of offering to integrate again.' },
  { id: 'confirm', kind: 'user', label: 'Confirm integration', start: /^\? Integrate Fingerprint into /, src: WIZARD, what: 'Asks for permission before the agent edits files. `--yes` skips this.' },
  { id: 'agent-frontend', kind: 'agent', label: 'Agent · frontend', start: /^◇ Setting up Fingerprint$/, src: WIZARD, what: 'The agent applies the frontend skill: installs the SDK, wires identification into the app, then reports what it changed, the Get Started checklist, and how to verify.' },
  { id: 'agent-backend', kind: 'agent', label: 'Agent · server-side verification', start: /^◇ Setting up server-side verification$/, src: WIZARD, what: 'The agent applies the backend skill: installs the server SDK and adds an endpoint that verifies the event with the secret key.' },
  { id: 'install', kind: 'auto', label: 'Install packages', start: /^◇ Installing /, src: ['src/wizard/packages.ts'], what: 'Installs the packages the skill asks for with the detected package manager (npm, pnpm, pip…). If this fails the step is not complete.' },
  { id: 'whats-next', kind: 'user', label: 'What’s next?', start: /^\? What's next\?/, src: WIZARD, what: 'After a step is applied, proposes the remaining Get Started steps. Steps already done are no longer offered; stopping is always possible and `fingerprint` resumes later.' },
  { id: 'backend-path', kind: 'user', label: 'Backend path', start: /^\? Server-side verification needs a backend/, src: WIZARD, what: 'Server-side verification needs a backend. When this repo has none, asks where it lives (Enter skips).' },
  { id: 'subdomain', kind: 'user', label: 'Custom subdomain', start: /^(◇ Setting up [\w-]+(\.[\w-]+)+$|\? .*(subdomain|hostname))/i, src: SUBDOMAIN, what: 'Sets up a custom subdomain so the agent is served from your own domain, past ad blockers.' },
  { id: 'which-key', kind: 'user', label: 'Which key?', start: /^\? Which API key do you need\?/, src: KEYS, what: '`keys` without a type asks which key you need.' },
]

export const nodeById = (id) => NODES.find((n) => n.id === id)

export function commandNode(args) {
  const n = NODES.find((n) => n.cmd && n.cmd(args))
  return n ? n.id : args[0] ?? 'fingerprint'
}

export function lineNode(line) {
  if (!line || line === ELLIPSIS) return null
  const n = NODES.find((n) => n.start && n.start.test(line))
  return n ? n.id : null
}

// The journey a spec describes, from its expected lines alone (no run needed).
export function journeyOfSpec(blocks) {
  const out = []
  for (const b of blocks) {
    out.push(commandNode(b.args))
    for (const seg of b.segments) for (const line of seg) { const id = lineNode(line); if (id) out.push(id) }
  }
  return out
}

// The journey a run produced: the diff ops of every block, cut into nodes, each with a verdict.
// `blocks`: [{ args, exit, actualExit, segments: [ops…], notes: [] }]. A node fails when any line in
// it differs from the design; a block's exit mismatch or bail-out lands on its last node. A screen
// the CLI showed that the design never asked for is a `detour` (it always fails).
export function journeyOfRun(blocks) {
  const nodes = []
  let cur = null
  const open = (id, block, seg, detour) => { cur = { id, label: nodeById(id)?.label ?? id, kind: nodeById(id)?.kind ?? 'auto', block, seg, ops: 0, fails: 0, detour }; nodes.push(cur); return cur }
  blocks.forEach((b, bi) => {
    // The entry node is the command exactly as the user typed it.
    const cmd = `fingerprint${b.args.length ? ` ${b.args.join(' ')}` : ''}`
    Object.assign(open(commandNode(b.args), bi, 0, false), { cmd, label: b.args.length ? b.args.join(' ') : cmd })
    b.segments.forEach((ops, si) => {
      for (const o of ops) {
        const line = o.exp ?? o.act ?? ''
        const id = lineNode(line)
        if (id) open(id, bi, si, o.op === '+')
        cur.ops++
        if (o.op === '-' || o.op === '+') cur.fails++
        readPrompt(cur, line)
      }
    })
    if (b.actualExit !== b.exit) cur.fails++
    cur.fails += (b.notes ?? []).length
  })
  return nodes.map((n) => ({ ...n, ok: n.fails === 0 }))
}

// A prompt node remembers its question, the options the CLI listed and the answer the user gave:
//   ? Do you already have a Fingerprint account?      → question
//   ❯ Yes — log in / No — create one                  → options (a (Y/n) confirm is Yes / No)
//   ✔ Do you already have a Fingerprint account? Yes — log in   → answer (inquirer rewrites the line)
export function readPrompt(node, line) {
  if (!node.question) {
    const q = line.match(/^\? (.*)$/)
    if (!q) return
    const confirm = q[1].match(/^(.*) \((Y\/n|y\/N)\)$/)
    node.question = (confirm ? confirm[1] : q[1]).trim()
    node.options = confirm ? ['Yes', 'No'] : []
    node.listing = !confirm
    return
  }
  if (node.listing) {
    const opt = line.match(/^(?:❯ |  )(\S.*)$/)
    if (opt && !/navigate/.test(opt[1])) { node.options.push(opt[1].trim()); return }
    if (line === '' || /navigate/.test(line)) node.listing = false
  }
  const done = line.match(/^✔ (.*)$/)
  if (done && node.answer === undefined && done[1].startsWith(node.question)) node.answer = done[1].slice(node.question.length).trim()
}

// The journey a spec designs, with prompts read the same way: the ideal flow, no run needed.
// `condition` names the state the spec starts from (signed in / out, which repo), for the flow map.
export function journeyOfDesign(header, blocks) {
  const nodes = []
  let cur = null
  const open = (id) => { cur = { id, label: nodeById(id)?.label ?? id, kind: nodeById(id)?.kind ?? 'auto', lines: [] }; nodes.push(cur); return cur }
  for (const b of blocks) {
    const cmd = `fingerprint${b.args.length ? ` ${b.args.join(' ')}` : ''}`
    Object.assign(open(commandNode(b.args)), { cmd, label: b.args.length ? b.args.join(' ') : cmd })
    b.segments.forEach((seg, si) => {
      for (const line of seg) {
        if (line === ELLIPSIS) continue
        const id = lineNode(line)
        if (id) open(id)
        cur.lines.push(line)
        readPrompt(cur, line)
      }
      if (si < b.inputs.length && cur.question && cur.answer === undefined) cur.typed = b.inputs[si]
    })
  }
  const auth = { none: 'signed out', expired: 'session expired', 'expired-no-refresh': 'session expired (no refresh)' }[header.auth] ?? 'signed in'
  const repo = header.repo ? 'in an app' : 'empty directory'
  return { nodes, condition: { auth, repo }, stack: header.repo ? header.repo.replace(/^stacks\//, '') : 'empty directory' }
}

export function renderJourney(nodes) {
  return nodes.map((n) => { const t = n.cmd ? n.label : n.answer !== undefined ? `${n.id}=${n.answer}` : n.id; return n.detour ? `⟨${t}⟩` : n.ok === false ? `${t}✖` : t }).join(' → ')
}

// Changed CLI source files → the nodes they belong to. Files under SHARED_SRC (or in src/ but mapped
// nowhere) touch every journey; files outside src/ touch none.
export function nodesForFiles(files) {
  const touched = new Set()
  let all = false
  const unmapped = []
  for (const f of files) {
    if (!f.startsWith('src/')) continue
    if (SHARED_SRC.some((p) => f.startsWith(p))) { all = true; continue }
    let hit = false
    for (const n of NODES) if (n.src.some((p) => f.startsWith(p))) { touched.add(n.id); hit = true }
    if (!hit) { all = true; unmapped.push(f) }
  }
  return { nodes: [...touched], all, unmapped }
}
