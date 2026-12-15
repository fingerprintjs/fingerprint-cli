// Runs one CLI command in a real pty and captures what a person would have seen: the screen is
// cut into frames at every prompt, and the keys typed at each prompt are recorded between them.
// Two drivers share this: the runner types the keys a spec lists; the recorder forwards a human.
import pty from 'node-pty'
import { chmodSync, existsSync, readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

// node-pty 1.1.0 ships its macOS spawn-helper without the executable bit, and every spawn then fails
// with "posix_spawnp failed". Set it here so a plain `pnpm install` is all the setup there is.
export function fixSpawnHelper() {
  const prebuilds = join(dirname(dirname(createRequire(import.meta.url).resolve('node-pty'))), 'prebuilds')
  if (!existsSync(prebuilds)) return
  for (const d of readdirSync(prebuilds)) { const h = join(prebuilds, d, 'spawn-helper'); if (existsSync(h)) try { chmodSync(h, 0o755) } catch {} }
}
fixSpawnHelper()
import { replay } from './screen.mjs'
import { keysToBytes, bytesToKeys } from './spec.mjs'

const IDLE_MS = 200
// Wide enough that inquirer never wraps an echoed path; the banner needs 90 and nothing else reflows.
const COLS = 200

const isPrompt = (line) => /^\? /.test(line ?? '')
const findPrompt = (lines, from) => {
  for (let i = lines.length - 1; i >= from; i--) if (isPrompt(lines[i])) return i
  return null
}

// answers: spec key strings typed in order (runner), or `null` to forward process.stdin (recorder).
export function runCommand({ cmd, args, cwd, env, answers, vars = {}, timeoutMs = 60_000, onData, promptTimeoutMs = 3_000 }) {
  return new Promise((resolve) => {
    const term = pty.spawn(cmd, args, { name: 'xterm-256color', cols: COLS, rows: 40, cwd, env })
    const interactive = answers === null
    const pending = interactive ? [] : [...answers]
    let raw = ''
    const frames = []
    const sent = []
    let frameStart = 0
    let livePrompt = null // row of the prompt currently waiting for keys
    let typed = ''
    let idle = null
    let unanswered = null
    let timedOut = false
    let unexpectedPrompt = false

    const deadline = setTimeout(() => { timedOut = true; term.kill() }, timeoutMs)

    const settle = () => {
      const lines = replay(raw)
      if (livePrompt !== null) {
        // Inquirer rewrites the `? question` row as `✔ question answer` once it has the answer.
        if (isPrompt(lines[livePrompt])) return
        sent.push(typed)
        frameStart = livePrompt
        livePrompt = null
        typed = ''
      }
      const row = findPrompt(lines, frameStart)
      if (row === null) return
      frames.push(lines.slice(frameStart))
      livePrompt = row
      if (interactive) return
      if (!pending.length) {
        // The CLI asked something the spec has no answer for: give it a moment (a prompt can repaint),
        // then fail the run rather than hang on it.
        unanswered = setTimeout(() => { unexpectedPrompt = true; term.write('\x03') }, promptTimeoutMs)
        return
      }
      typed = pending.shift()
      term.write(keysToBytes(typed, vars))
    }

    term.onData((data) => {
      raw += data
      onData?.(data)
      clearTimeout(idle)
      idle = setTimeout(settle, IDLE_MS)
    })

    let stdinHandler
    if (interactive) {
      process.stdin.setRawMode?.(true)
      process.stdin.resume()
      stdinHandler = (chunk) => {
        const bytes = chunk.toString()
        if (livePrompt !== null) typed += bytesToKeys(bytes)
        term.write(bytes)
      }
      process.stdin.on('data', stdinHandler)
    }

    term.onExit(({ exitCode }) => {
      clearTimeout(deadline)
      clearTimeout(idle)
      clearTimeout(unanswered)
      if (interactive) {
        process.stdin.off('data', stdinHandler)
        process.stdin.setRawMode?.(false)
        process.stdin.pause()
      }
      const lines = replay(raw)
      // The exit usually lands before the idle settle after the last answer, so close that frame here.
      if (livePrompt !== null && !isPrompt(lines[livePrompt])) {
        sent.push(typed)
        frameStart = livePrompt
        livePrompt = null
      }
      if (livePrompt !== null) {
        // Exited with the prompt still on screen (ctrl-c, or the unexpected-prompt bail-out above).
        if (typed || unexpectedPrompt) sent.push(typed || '<ctrl-c>')
        frames[frames.length - 1] = lines.slice(frameStart)
      } else {
        frames.push(lines.slice(frameStart))
      }
      resolve({ frames, sent, exitCode, raw, timedOut, unexpectedPrompt })
    })
  })
}
