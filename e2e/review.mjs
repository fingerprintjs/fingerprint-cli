#!/usr/bin/env node
// Which flows a change touches, and what a user sees before and after, side by side.
//
//   node e2e/review.mjs <base-ref> <head-ref> [--title <text>] [--out <file.html>]
//   node e2e/review.mjs --runs <base-run-dir> <head-run-dir> [--base-ref <ref> --head-ref <ref>]   reuse two finished runs
//
// Replays every mocked spec against both builds and compares what the CLI printed (not what the
// specs expect), so it works for a change whose specs are not updated yet. Writes one HTML page.
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const args = process.argv.slice(2)
const opt = (name) => { const i = args.indexOf(`--${name}`); return i < 0 ? undefined : args.splice(i, 2)[1] }
const title = opt('title'); const baseRef = opt('base-ref'); const headRef = opt('head-ref'); const out = resolve(opt('out') ?? join(HERE, 'runs', 'review.html'))
const reuse = args[0] === '--runs' && args.shift()
if (args.length !== 2) { console.error('usage: node e2e/review.mjs <base-ref> <head-ref> [--title <text>] [--out <file.html>]'); process.exit(2) }

const git = (...a) => execFileSync('git', a, { cwd: HERE, encoding: 'utf8' }).trim()
function runAt(ref, label) {
  spawnSync('node', [join(HERE, 'e2e.mjs'), 'run', '--quiet', '--ref', ref, '--label', label], { cwd: HERE, stdio: ['ignore', 'ignore', 'inherit'] })
  const dir = readdirSync(join(HERE, 'runs')).filter((d) => d.endsWith(`-${label}`)).sort().pop()
  if (!dir) throw new Error(`no run found for ${ref}`)
  return join(HERE, 'runs', dir)
}
const [baseDir, headDir] = reuse ? args.map((a) => resolve(a)) : [runAt(args[0], 'review-base'), runAt(args[1], 'review-head')]

const walk = (d) => readdirSync(d).flatMap((n) => { const p = join(d, n); return statSync(p).isDirectory() ? walk(p) : n === 'actual.cli' ? [p] : [] })
// Ports and run folders differ on every run; they are not a change in what the user sees.
const clean = (s) => s.replace(/http:\/\/127\.0\.0\.1:\d+\/authorize\S*/g, '{{authorize-url}}').replace(/\S*\/runs\/[^/\s]+\//g, '')
function read(file) {
  if (!existsSync(file)) return null
  const lines = clean(readFileSync(file, 'utf8')).replace(/\n$/, '').split('\n')
  const end = lines[0] === '---' ? lines.indexOf('---', 1) : -1
  const head = Object.fromEntries(lines.slice(1, Math.max(end, 1)).map((l) => l.match(/^([\w-]+):\s*(.*)$/)).filter(Boolean).map((m) => [m[1], m[2]]))
  return { head, body: lines.slice(end + 1) }
}
// Line diff (longest common subsequence): rows of [before, after]; null on a side means no such line.
function rows(a, b) {
  const n = a.length, m = b.length, t = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1))
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) t[i][j] = a[i] === b[j] ? t[i + 1][j + 1] + 1 : Math.max(t[i + 1][j], t[i][j + 1])
  const del = [], add = [], outRows = []
  const flush = () => { for (let k = 0; k < Math.max(del.length, add.length); k++) outRows.push([del[k] ?? null, add[k] ?? null, 1]); del.length = add.length = 0 }
  let i = 0, j = 0
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) { flush(); outRows.push([a[i], b[j], 0]); i++; j++ }
    else if (j < m && (i === n || t[i][j + 1] >= t[i + 1][j])) add.push(b[j++])
    else del.push(a[i++])
  }
  flush(); return outRows
}
const ids = [...new Set([...walk(baseDir).map((p) => relative(baseDir, dirname(p))), ...walk(headDir).map((p) => relative(headDir, dirname(p)))])].sort()
const flows = ids.map((id) => {
  const b = read(join(baseDir, id, 'actual.cli')), h = read(join(headDir, id, 'actual.cli'))
  const spec = join(HERE, 'specs', `${id}.cli`)
  const expected = existsSync(spec) ? read(spec) : null
  const r = rows(b?.body ?? [], h?.body ?? [])
  const changed = r.some((x) => x[2])
  // Does the spec already describe what the change prints? Wildcards make an exact compare too strict, so only for changed lines.
  const specText = expected ? expected.body.join('\n') : ''
  const specHasNew = changed && r.filter((x) => x[2] && x[1] != null && x[1].trim()).every((x) => specText.includes(x[1]))
  return { id, side: id.split('/')[0], title: (h ?? b).head.title ?? id, path: `e2e/specs/${id}.cli`, changed, specHasNew, rows: changed ? r : undefined }
})
let files = [], commits = []
const refs = reuse ? [baseRef, headRef] : args
if (refs[0] && refs[1]) { try { files = git('diff', '--name-only', `${refs[0]}...${refs[1]}`).split('\n').filter(Boolean); commits = git('log', '--format=%s', `${refs[0]}..${refs[1]}`, '--no-merges').split('\n').filter(Boolean) } catch {} }
const data = { title: title ?? `${refs[0] ?? args[0]} → ${refs[1] ?? args[1]}`, base: refs[0] ?? args[0], head: refs[1] ?? args[1], files, commits, flows, date: new Date().toISOString().slice(0, 10) }
writeFileSync(out, readFileSync(join(HERE, 'lib', 'review.template.html'), 'utf8').replace('__DATA__', JSON.stringify(data).replace(/</g, '\\u003c')))
const changed = flows.filter((f) => f.changed)
console.log(`${changed.length} of ${flows.length} flows changed${changed.length ? ':\n' + changed.map((f) => `  · ${f.id}  ${f.title}`).join('\n') : ''}\n${out}`)
