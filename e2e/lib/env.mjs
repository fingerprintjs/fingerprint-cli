// Where things live and how to get a CLI build and a fresh repo copy for a run.
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
// The harness lives in the CLI repo, so the CLI under test is the checkout it sits in.
export const CLI_REPO = process.env.CLI_REPO ?? dirname(ROOT)
// Sample apps for the onboarding specs: a checkout of fingerprintjs/sample-stacks.
export const STACKS_REPO = process.env.STACKS_REPO ?? join(homedir(), 'Dev/fingerprint-sample-stacks')
export const SPECS_DIR = join(ROOT, 'specs')
export const RUNS_DIR = join(ROOT, 'runs')
// The e2e login lives in its own HOME so live runs never touch (or rotate) your personal session.
export const E2E_HOME = join(ROOT, '.home')

const git = (repo, ...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

// `--cli <dist/index.js>` uses that build; `--ref <git ref>` builds the CLI at that commit into
// .cli/<sha> once; the default is the working tree of CLI_REPO (whatever `pnpm build` last produced).
export function resolveCli({ ref, cli } = {}) {
  if (cli) return { path: resolve(cli), label: 'custom', version: readVersion(dirname(dirname(resolve(cli)))) }
  if (!ref) {
    const path = join(CLI_REPO, 'dist', 'index.js')
    if (!existsSync(path)) throw new Error(`no build at ${path} — run pnpm build in ${CLI_REPO}, or pass --ref`)
    const sha = git(CLI_REPO, 'rev-parse', '--short', 'HEAD')
    const dirty = git(CLI_REPO, 'status', '--porcelain', '--', 'src') !== ''
    const branch = git(CLI_REPO, 'rev-parse', '--abbrev-ref', 'HEAD')
    return { path, label: `${branch.replace(/\//g, '_')}@${sha}${dirty ? '+local' : ''}`, version: readVersion(CLI_REPO) }
  }
  try { git(CLI_REPO, 'fetch', '-q', 'origin') } catch {}
  let sha
  try { sha = git(CLI_REPO, 'rev-parse', '--verify', `origin/${ref}^{commit}`) } catch { sha = git(CLI_REPO, 'rev-parse', '--verify', `${ref}^{commit}`) }
  const short = sha.slice(0, 7)
  const dir = join(ROOT, '.cli', short)
  const path = join(dir, 'dist', 'index.js')
  if (!existsSync(path)) {
    console.log(`==> building CLI ${ref} (${short})`)
    git(CLI_REPO, 'worktree', 'prune')
    if (!existsSync(dir)) git(CLI_REPO, 'worktree', 'add', '-q', '--detach', dir, sha)
    execFileSync('pnpm', ['install', '--frozen-lockfile', '--silent'], { cwd: dir, stdio: 'inherit' })
    execFileSync('pnpm', ['run', 'build'], { cwd: dir, stdio: 'ignore' })
  }
  return { path, label: `${ref.replace(/\//g, '_')}@${short}`, version: readVersion(dir) }
}

function readVersion(repo) {
  try { return JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8')).version } catch { return '?' }
}

// A pristine copy of what the spec's `repo:` names, as its own git repo so the run's changes diff
// cleanly: `stacks/<name>` from the committed sample-stacks tree (local edits there are ignored),
// `fixtures/<name>` from this repo, or nothing for an empty directory.
export function prepareRepo(source, dest) {
  mkdirSync(dest, { recursive: true })
  if (source?.startsWith('stacks/')) {
    const depth = source.split('/').length
    const archive = execFileSync('git', ['-C', STACKS_REPO, 'archive', 'HEAD', '--', source], { maxBuffer: 256 * 1024 * 1024 })
    execFileSync('tar', ['-x', '-C', dest, `--strip-components=${depth}`], { input: archive })
  } else if (source) {
    cpSync(join(ROOT, source), dest, { recursive: true })
  }
  execFileSync('git', ['init', '-q'], { cwd: dest })
  execFileSync('git', ['add', '-A'], { cwd: dest })
  execFileSync('git', ['-c', 'user.email=e2e@local', '-c', 'user.name=e2e', 'commit', '-qm', 'baseline', '--allow-empty'], { cwd: dest })
  return dest
}

// What the run changed in a prepared repo (lockfiles, secrets and installed skills left out).
export function repoDiff(dir) {
  execFileSync('git', ['add', '-A'], { cwd: dir })
  const ex = ['.', ':!*lock*', ':!*.env*', ':!.claude', ':!node_modules', ':!**/node_modules/**', ':!**/.venv/**', ':!**/__pycache__/**']
  const opts = { cwd: dir, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }
  const stat = execFileSync('git', ['diff', '--cached', '--stat', '--', ...ex], opts)
  const patch = execFileSync('git', ['diff', '--cached', '--', ...ex], opts)
  return { stat, patch }
}
