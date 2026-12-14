// Replays raw pty output into the text the terminal finally showed. Inquirer redraws its prompt in
// place on every keystroke and the spinner repaints its line 12 times a second, so stripping escape
// codes alone would leave every intermediate frame in the transcript.
export function replay(raw) {
  const lines = ['']
  let row = 0
  let col = 0
  const put = (ch) => {
    const l = lines[row].padEnd(col)
    lines[row] = l.slice(0, col) + ch + l.slice(col + 1)
    col++
  }
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i]
    if (c === '\x1b') {
      // CSI (cursor/erase), OSC (window title — swallowed whole), or a lone two-byte escape.
      const m = raw.slice(i, i + 64).match(/^\x1b\[([?\d;]*)([A-Za-z])|^\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|^\x1b[()][A-Z0-9]|^\x1b./)
      if (!m) continue
      i += m[0].length - 1
      const n = Number(m[1]) || 1
      switch (m[2]) {
        case 'A': row = Math.max(0, row - n); break
        case 'B': row += n; while (lines.length <= row) lines.push(''); break
        case 'C': col += n; break
        case 'D': col = Math.max(0, col - n); break
        case 'G': col = (Number(m[1]) || 1) - 1; break
        case 'K': lines[row] = m[1] === '2' ? '' : lines[row].slice(0, col); break
        case 'J': lines[row] = lines[row].slice(0, col); lines.length = row + 1; break
      }
    } else if (c === '\n') {
      row++
      col = 0
      while (lines.length <= row) lines.push('')
    } else if (c === '\r') col = 0
    else if (c === '\b') col = Math.max(0, col - 1)
    else if (c >= ' ' || c === '\t') put(c)
  }
  const out = lines.map((l) => l.trimEnd())
  while (out.length && out.at(-1) === '') out.pop()
  return out
}
