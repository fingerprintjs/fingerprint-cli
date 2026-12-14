import { ELLIPSIS } from './spec.mjs'

// Does one expected line accept one actual line? `{{name}}` is a wildcard within the line.
export function lineMatches(expected, actual) {
  if (!expected.includes('{{')) return expected === actual
  const re = expected
    .split(/\{\{[\w-]*\}\}/)
    .map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('(.*?)')
  return new RegExp(`^${re}$`).test(actual)
}

// Minimum-edit alignment of expected lines against actual lines, where `…` absorbs any run of
// actual lines for free. Returns the alignment as ops: ' ' match, '-' expected but missing,
// '+' present but unexpected, '…' absorbed by an ellipsis. cost 0 means the spec passes.
export function diffLines(expected, actual) {
  const n = expected.length
  const m = actual.length
  const W = m + 1
  const cost = new Int32Array((n + 1) * W)
  const move = new Uint8Array((n + 1) * W) // 1 match, 2 del, 3 ins, 4 absorb, 5 ellipsis-done
  for (let i = n; i >= 0; i--) {
    for (let j = m; j >= 0; j--) {
      const k = i * W + j
      if (i === n && j === m) { cost[k] = 0; continue }
      let best = Infinity
      let mv = 0
      const consider = (c, which) => { if (c < best) { best = c; mv = which } }
      if (i < n && expected[i] === ELLIPSIS) {
        consider(cost[(i + 1) * W + j], 5)
        if (j < m) consider(cost[k + 1], 4)
      } else if (i < n && j < m && lineMatches(expected[i], actual[j])) {
        consider(cost[(i + 1) * W + j + 1], 1)
      }
      if (i < n) consider(1 + cost[(i + 1) * W + j], 2)
      if (j < m) consider(1 + cost[k + 1], 3)
      cost[k] = best
      move[k] = mv
    }
  }
  const ops = []
  for (let i = 0, j = 0; i < n || j < m; ) {
    switch (move[i * W + j]) {
      case 1: ops.push({ op: ' ', exp: expected[i], act: actual[j] }); i++; j++; break
      case 2: ops.push({ op: '-', exp: expected[i] }); i++; break
      case 3: ops.push({ op: '+', act: actual[j] }); j++; break
      case 4: ops.push({ op: '…', idx: i, act: actual[j] }); j++; break
      case 5: ops.push({ op: '…', idx: i }); i++; break
    }
  }
  return { cost: cost[0], ops }
}

// Human-readable alignment: expected text for matches (so wildcards stay visible), absorbed lines
// dimmed under their ellipsis, and -/+ for the differences.
export function renderDiff(ops) {
  const out = []
  let absorbed = null
  for (const o of ops) {
    if (o.op === '…') {
      if (absorbed !== o.idx) { out.push(`  ${ELLIPSIS}`); absorbed = o.idx }
      if (o.act !== undefined) out.push(`  ┊ ${o.act}`)
      continue
    }
    absorbed = null
    out.push(`${o.op === ' ' ? ' ' : o.op} ${o.op === '+' ? o.act : o.exp}`)
  }
  return out.join('\n')
}

// The spec lines that would make this run pass, keeping every wildcard and ellipsis that still held.
export function updatedLines(ops) {
  const out = []
  let seen = -1
  for (const o of ops) {
    if (o.op === '…') { if (seen !== o.idx) { out.push(ELLIPSIS); seen = o.idx } continue }
    seen = -1
    if (o.op === ' ') out.push(o.exp)
    else if (o.op === '+') out.push(o.act)
  }
  return out
}
