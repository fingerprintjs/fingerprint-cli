#!/usr/bin/env node
import { Command } from 'commander'
import { login, signup, startAuth, logout, whoami } from './commands/auth.js'
import { keysCommand } from './commands/keys.js'
import { integrateCommand } from './commands/integrate.js'
import { registerSubdomainsCommands } from './commands/subdomains.js'
import { getAuthState } from './auth/tokenStore.js'
import { hasUsableSession } from './auth/refresh.js'
import { setCiContext, isCi } from './utils/ci.js'
import { setVerbose } from './utils/verbose.js'
import { setInteractive } from './utils/interactive.js'
import { color } from './utils/color.js'
import { printFiglet } from './utils/figlet.js'
import { track } from './analytics/track.js'
import { markFailure, runFailure } from './analytics/failure.js'
import { CodedError, errorCode } from './errors.js'
import { VERSION } from './version.js'
import { useCasesById } from './wizard/skills.js'

const program = new Command()
program.name('fingerprint').description('Fingerprint CLI dashboard companion').version(VERSION)

// Global flags shared by every command, used for headless/CI runs.
program
  .option('--ci', 'never prompt; auto-confirm non-destructive actions and fail fast on missing input')
  .option('-y, --yes', 'skip confirmation prompts')
  .option('--verbose', "show the agent's individual steps (file reads, edits, tool calls)")
  .option('--interactive', 'ask before each file edit and package install (default: apply automatically)')
  .option('--use-case <ids>', 'set up for these use cases (comma-separated ids, e.g. account-takeover) instead of asking')

// Seed the CI/headless session from global flags before any command runs.
program.hook('preAction', () => {
  const opts = program.opts<{ ci?: boolean; yes?: boolean; verbose?: boolean; interactive?: boolean }>()
  const ci = Boolean(opts.ci) || process.env.CI === 'true'
  setCiContext({ ci, yes: Boolean(opts.yes) || ci })
  setVerbose(Boolean(opts.verbose))
  // Per-step prompting needs a human; never enable it in CI/headless runs.
  setInteractive(Boolean(opts.interactive) && !ci)
})

let ranUnknownCommand = false

// Recorded here and reported once the run settles. postAction would be tidier but is skipped when
// the action throws, which lost exactly the commands worth measuring: integrate fails often enough
// in real use that `login` and `default` were going missing entirely.
let invokedCommand: string | undefined
program.hook('preAction', async (_thisCommand, actionCommand) => {
  invokedCommand = actionCommand === program ? undefined : commandPath(actionCommand)
  ranUnknownCommand = actionCommand === program && Boolean(actionCommand.args[0])
  if (ranUnknownCommand) return
  // A global option, so commander accepts it anywhere; only onboarding has a setup question to answer.
  if (program.opts().useCase && actionCommand !== program && actionCommand.name() !== 'integrate') {
    throw new CodedError('use_case_not_supported', '--use-case only works with `fingerprint` and `fingerprint integrate`.')
  }
  // Before the action runs, so it lands whether or not the run ever reaches an account, and whether
  // or not it finishes. `cli_command_run` only reports runs that settle, which misses the person who
  // reads the prompt and closes the terminal.
  await track('cli_run_started', { command: invokedCommand ?? 'default' })
})

// After the run settles, so `login` has written credentials by the time we look for a workspace. A
// run that never got them reports through the unauthenticated route instead of going unrecorded.
async function reportRun(status: 'ok' | 'error'): Promise<void> {
  const failure = status === 'error' ? (runFailure() ?? { code: 'unknown' }) : undefined

  await track(
    'cli_command_run',
    {
      command: invokedCommand ?? (ranUnknownCommand ? 'unknown' : 'default'),
      status,
      ...(failure ? { error_code: failure.code } : {}),
      ...(failure?.message ? { error_message: failure.message } : {}),
    },
    { final: true }
  )
}

program
  .command('login')
  .description('Log in through the browser')
  .action(async () => login())
program
  .command('signup')
  .description('Create a Fingerprint account through the browser')
  .action(async () => signup())
program.command('logout').action(logout)
program.command('whoami').action(whoami)

program
  .command('keys')
  .description('Print an API key for the active workspace')
  .argument('[type]', 'key type: public | secret (prompts if omitted)')
  .action((type) => keysCommand(type))

program
  .command('integrate')
  .description('Analyze the current repo and apply the Fingerprint integration')
  .option('--path <dir>', 'repo to analyze (default: current directory)')
  .option('--analyze', 'only analyze; do not apply the integration')
  .option('--subdomain <fqdn>', 'go straight to the custom subdomain step for this hostname (start or resume it)')
  .option('--yes', 'skip the confirmation prompt')
  .option('--verbose', "show the agent's individual steps (file reads, edits, tool calls)")
  .option('--interactive', 'ask before each file edit and package install (default: apply automatically)')
  .option('--use-case <ids>', 'set up for these use cases (comma-separated ids, e.g. account-takeover) instead of asking')
  .action((opts) => {
    if (opts.verbose) setVerbose(true)
    if (opts.interactive && !isCi()) setInteractive(true)
    if (opts.subdomain && (opts.useCase ?? program.opts().useCase)) {
      throw new CodedError('use_case_not_supported', '--use-case and --subdomain can’t be combined: --subdomain runs only the custom subdomain step.')
    }
    const useCases = useCasesFrom(opts.useCase ?? program.opts().useCase)
    return integrateCommand({ path: opts.path, analyze: opts.analyze, yes: opts.yes, subdomain: opts.subdomain, useCases })
  })

registerSubdomainsCommands(program)

// Default command: `fingerprint` with no subcommand. Route by where the user is so the whole
// onboarding is one command (login → integrate, resuming from any point). Signup + workspace/region
// selection all happen in the browser during login, so by the time we're authenticated the workspace
// is already chosen.
async function defaultCommand(unknownCommand?: string) {
  // Registered subcommands are dispatched by commander before the default action runs, so any
  // positional that reaches here is an unrecognized command (typically a typo). Fail with a friendly
  // hint instead of commander's bare "too many arguments".
  if (unknownCommand) {
    reportUnknownCommand(unknownCommand)
    return
  }
  const auth = getAuthState()
  // A stored key isn't a live session, so check the token too: otherwise an expired login announces
  // "Signed in" a few lines above the sign-in-required failure it's about to hit.
  const signedIn = Boolean(auth?.managementApiKey) && hasUsableSession()

  // Welcome message: what Fingerprint does, what this CLI does about it, and where to go next.
  // Deliberately not a step list — the only step the user takes is answering the account prompt
  // below; signing up, picking a workspace and region all happen in the browser after that.
  printFiglet()
  console.log()
  console.log(color.brand('   Welcome to the Fingerprint CLI.'))
  console.log()
  console.log(color.dim('   Fingerprint identifies returning browsers and devices with a stable'))
  console.log(color.dim('   visitor ID. Smart Signals add device intelligence to help detect bots'))
  console.log(color.dim('   and suspicious activity.'))
  console.log()
  console.log(color.dim('   This CLI sets up Fingerprint end to end. It detects your stack, provisions'))
  console.log(color.dim('   API keys, and writes the integration into your code.'))
  console.log()
  console.log(signedIn ? `   Signed in · workspace ${auth?.workspaceId}` : '   Sign in or create an account to get started.')
  console.log()
  const commands: [string, string][] = [
    ['fingerprint', 'this guided setup, start to finish'],
    ['fingerprint integrate', 'add Fingerprint to the repo in this directory'],
    ['fingerprint keys', 'print a public or secret API key'],
    ['fingerprint subdomains', 'manage custom subdomains for this workspace'],
    ['fingerprint whoami', 'show the signed-in workspace'],
    ['fingerprint --help', 'every command and flag'],
  ]
  const width = Math.max(...commands.map(([name]) => name.length))
  console.log(color.dim('   Commands'))
  for (const [name, description] of commands) {
    console.log(`     ${name.padEnd(width)}  ${color.dim(description)}`)
  }
  console.log()

  // After the welcome, which shows while the skills are fetched, and before sign-in, so a mistyped
  // id fails without the user doing anything.
  const useCases = useCasesFrom(program.opts().useCase)

  if (!signedIn) {
    if (isCi()) throw new CodedError('not_authenticated', 'Not authenticated. Run `fingerprint login` first.')
    // A stored key means they have an account, so skip the login/signup question.
    await (auth?.managementApiKey ? login({ useCases }) : startAuth({ useCases }))
    return
  }

  // Authenticated (workspace already chosen in the browser) → integrate the repo in the current
  // directory (provisions keys + applies).
  await integrateCommand({ chained: true, useCases })
}

function useCasesFrom(flag?: string) {
  if (!flag) return undefined
  const ids = flag.split(',').map((id) => id.trim().toLowerCase()).filter(Boolean)
  return useCasesById([...new Set(ids)])
}

function commandPath(command: Command): string {
  const names: string[] = []
  for (let current: Command | null = command; current && current !== program; current = current.parent) {
    names.unshift(current.name())
  }
  return names.join('-')
}

// A variadic optional positional lets the bare `fingerprint` run onboarding while still catching an
// unknown command (even a multi-word one) instead of erroring with "too many arguments".
program
  .argument('[command...]', 'command to run (omit to run the full onboarding)')
  .action((args: string[]) => defaultCommand(args[0]))

// Friendly unknown-command message with a "did you mean" suggestion, in place of commander's terse
// argument error. Known command names + aliases are the suggestion pool.
function reportUnknownCommand(name: string): void {
  const known = program.commands.flatMap((c) => [c.name(), ...c.aliases()])
  const suggestion = closestCommand(name, known)
  const message = `Unknown command "${name}".`
  console.error(message)
  if (suggestion) console.error(`Did you mean "${suggestion}"?`)
  console.error('\nRun `fingerprint --help` to see the available commands.')
  markFailure('unknown_command', message)
  process.exitCode = 1
}

// Nearest known command by edit distance, but only when it's a plausible typo (not any random word).
function closestCommand(input: string, candidates: string[]): string | undefined {
  let best: string | undefined
  let bestDist = Infinity
  for (const c of candidates) {
    const d = editDistance(input, c)
    if (d < bestDist) {
      bestDist = d
      best = c
    }
  }
  return best !== undefined && bestDist <= Math.max(2, Math.ceil(input.length / 3)) ? best : undefined
}

function editDistance(a: string, b: string): number {
  const dp = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0))
  for (let i = 0; i <= a.length; i++) dp[i][0] = i
  for (let j = 0; j <= b.length; j++) dp[0][j] = j
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
    }
  }
  return dp[a.length][b.length]
}

program
  .parseAsync()
  .then(() => reportRun(process.exitCode ? 'error' : 'ok'))
  .catch(async (err) => {
    console.error(err.message)
    process.exitCode = 1
    markFailure(errorCode(err), err)
    await reportRun('error')
  })
