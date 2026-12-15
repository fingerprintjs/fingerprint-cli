// A spec is the expected terminal session for one CLI flow — the "design" of a text UI. It is also
// the script that drives the run: every `> keys` line is typed at the prompt above it.
//
//   ---                              header: key: value
//   title: login reuses a session
//   auth: live                       none | live | expired | expired-no-refresh   (mocked mode)
//   repo: stacks/react-vite          fresh copy of a sample stack, or fixtures/<name>; omit for an empty dir
//   ---
//   $ fingerprint login              start the CLI with these args (several blocks run in order, same HOME)
//   ? Do you already have an account?
//   > <enter>                        keys to type once the prompt above is on screen
//   ✔ Signed in workspace {{id}}     {{name}} matches anything on that line
//   …                                any number of lines (agent output, npm chatter)
//   $ fingerprint whoami  # exit 1   expected exit code when not 0
//
// Keys: <enter> <up> <down> <tab> <space> <esc> <ctrl-c> <bs>, the glyphs ⏎ ↑ ↓, $REPO / $BACKEND for
// the paths of the copied repos, anything else is typed literally.

export const ELLIPSIS = '…'

export function parse(text) {
  const header = {}
  let body = text
  const fm = text.match(/^---\n([\s\S]*?)\n---\n?/)
  if (fm) {
    for (const line of fm[1].split('\n')) {
      const m = line.match(/^([\w-]+):\s*(.*)$/)
      if (m) header[m[1]] = m[2].trim()
    }
    body = text.slice(fm[0].length)
  }
  const blocks = []
  let block = null
  for (const raw of body.replace(/\n+$/, '').split('\n')) {
    const line = raw.trimEnd()
    const cmd = line.match(/^\$ fingerprint(?: (.*?))?(?:\s+# exit (\d+))?$/)
    if (cmd) {
      block = { args: splitArgs(cmd[1] ?? ''), exit: Number(cmd[2] ?? 0), segments: [[]], inputs: [] }
      blocks.push(block)
      continue
    }
    if (!block) {
      if (line) throw new Error(`spec: output before the first "$ fingerprint" line: ${line}`)
      continue
    }
    if (line.startsWith('> ')) {
      block.inputs.push(line.slice(2))
      block.segments.push([])
    } else {
      block.segments.at(-1).push(line === '...' ? ELLIPSIS : line)
    }
  }
  return { header, blocks }
}

export function serialize(header, blocks) {
  const out = ['---']
  for (const [k, v] of Object.entries(header)) out.push(`${k}: ${v}`)
  out.push('---')
  for (const b of blocks) {
    out.push(`$ fingerprint${b.args.length ? ` ${b.args.join(' ')}` : ''}${b.exit ? `  # exit ${b.exit}` : ''}`)
    b.segments.forEach((seg, i) => {
      if (i > 0) out.push(`> ${b.inputs[i - 1]}`)
      out.push(...seg)
    })
  }
  return out.join('\n') + '\n'
}

function splitArgs(s) {
  return [...s.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3])
}

const KEYS = {
  '<enter>': '\r', '⏎': '\r',
  '<up>': '\x1b[A', '↑': '\x1b[A',
  '<down>': '\x1b[B', '↓': '\x1b[B',
  '<tab>': '\t', '<space>': ' ', '<esc>': '\x1b', '<ctrl-c>': '\x03', '<bs>': '\x7f',
}
const NAMES = Object.fromEntries(Object.entries(KEYS).filter(([k]) => k.startsWith('<')).map(([k, v]) => [v, k]))

// Spec notation → bytes for the pty. `vars` fills $REPO-style placeholders.
export function keysToBytes(keys, vars = {}) {
  return keys
    .replace(/\$([A-Z]+)/g, (m, name) => vars[name] ?? m)
    .replace(/<[a-z-]+>|[⏎↑↓]/g, (tok) => KEYS[tok] ?? tok)
}

// Bytes a person typed → spec notation (the recorder).
export function bytesToKeys(bytes) {
  let out = ''
  for (let i = 0; i < bytes.length; i++) {
    const three = bytes.slice(i, i + 3)
    if (NAMES[three]) { out += NAMES[three]; i += 2; continue }
    const one = bytes[i]
    out += NAMES[one] ?? (one === '\n' ? '<enter>' : one)
  }
  return out
}
