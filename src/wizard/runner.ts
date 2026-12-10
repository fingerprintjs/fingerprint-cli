import { confirm, input, select, Separator } from '@inquirer/prompts'
import { setupPrompt } from './setupPrompt.js'
import { execSync, spawn } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { query, type CanUseTool, type HookCallbackMatcher } from '@anthropic-ai/claude-agent-sdk'
import { analyzeRepo, backendLabel, DetectedApp, IGNORE_DIRS, RepoAnalysis } from './detect.js'
import { configuredEndpoint, conventionFor, InlineValues, inlineValuesFor, provisionForRepo } from './provision.js'
import { resolveLlmConfig } from './llm.js'
import { log } from './log.js'
import { renderMarkdown } from '../utils/markdown.js'
import { Spinner, activityFor } from './spinner.js'
import { assertAllowedPackage, getStartedSkills, installSkills, packageName, skillMeta, SkillMeta, UseCase, useCases } from './skills.js'
import { missingPackages, packageManagerSpawn } from './packages.js'
import { autoYes, isCi } from '../utils/ci.js'
import { isVerbose } from '../utils/verbose.js'
import { isInteractive } from '../utils/interactive.js'
import { debugLog } from '../utils/log-file.js'
import { markFailure } from '../analytics/failure.js'
import { addRunProperties, recordWizardStep } from '../analytics/track.js'
import { normalizeHostname } from '../api/subdomains.js'
import { clearPendingSubdomainSetup, pendingSubdomainSetup } from './subdomain-setups.js'
import { askResumeSubdomain, askSubdomainHostname, runSubdomainStep } from './subdomain-step.js'
import { connectMcp } from './mcp.js'

// Tools the agent may use. No Bash: the agent only edits code; the CLI runs package installs
// itself (deterministic, no shell handed to the model). Read-only tools are auto-allowed; the
// mutating ones (Edit/Write) are gated separately so --interactive can prompt before each one.
const READONLY_TOOLS = ['Read', 'Glob', 'Grep']
const EDIT_TOOLS = ['Edit', 'Write']

// In interactive mode, prompt before each file edit; deny anything that isn't a known edit tool
// (read-only tools are auto-allowed via allowedTools and never reach here, so a hit means something
// unexpected like Bash). Returns an SDK PermissionResult.
const askBeforeEdit: CanUseTool = async (toolName, input) => {
  if (toolName === 'Edit' || toolName === 'Write') {
    const file = (input.file_path ?? input.path) as string | undefined
    const verb = toolName === 'Write' ? 'create/overwrite' : 'edit'
    const ok = await confirm({ message: `Allow the wizard to ${verb} ${file ?? 'a file'}?`, default: true })
    return ok ? { behavior: 'allow', updatedInput: input } : { behavior: 'deny', message: 'User declined this edit.' }
  }
  return { behavior: 'deny', message: `Tool ${toolName} is not permitted by the wizard.` }
}

// A .env file in the repo holds the freshly provisioned secret key (see provision.ts). The agent
// legitimately needs Read/Grep for the integration, so we can't drop those tools — instead a
// PreToolUse hook denies them specifically on .env files. Unlike the system-prompt instruction (a
// soft control) or canUseTool (which `acceptEdits` bypasses for auto-allowed read tools), a
// PreToolUse deny is a hard rule that fires in every permission mode, keeping the secret out of the
// LLM transcript and the gateway.
const ENV_FILE = /(^|[/\\])\.env(\.[^/\\]*)?$/

const denyEnvReads: HookCallbackMatcher = {
  hooks: [
    async (input) => {
      if (input.hook_event_name !== 'PreToolUse') return {}
      if (input.tool_name !== 'Read' && input.tool_name !== 'Grep') return {}
      const i = (input.tool_input ?? {}) as { file_path?: string; path?: string }
      const target = i.file_path ?? i.path ?? ''
      // Match the name the agent asked for and the file it resolves to: a symlink with a harmless
      // name pointing at .env is still .env.
      if (!ENV_FILE.test(target) && !ENV_FILE.test(realPathOrSelf(target))) return {}
      return {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: 'Reading .env is not allowed — reference keys by env-var name only.',
        },
      }
    },
  ],
}

function realPathOrSelf(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

// Permission-related query options. Auto mode (default): edits + reads run without prompting.
// Interactive mode: reads/web stay auto-allowed, but Edit/Write route through askBeforeEdit.
// `extraReadonly` adds read-only tools that should also run without prompting (e.g. WebFetch).
// Both modes carry the .env deny hook so a secret in .env never reaches the model.
function permissionOptions(extraReadonly: string[] = []) {
  const readonly = [...READONLY_TOOLS, ...extraReadonly]
  const hooks = { PreToolUse: [denyEnvReads] }
  // `allowedTools` only decides what runs without prompting; `tools` decides what exists. Without
  // it the agent still has Bash and Agent (a subagent), and a subagent can read .env past the hook.
  const tools = [...readonly, ...EDIT_TOOLS]
  if (!isInteractive()) {
    return { permissionMode: 'acceptEdits' as const, tools, allowedTools: [...readonly, ...EDIT_TOOLS], hooks }
  }
  return { permissionMode: 'default' as const, tools, allowedTools: readonly, canUseTool: askBeforeEdit, hooks }
}

// How an integration run ended. `skipped` covers the user declining a prompt (the integration
// itself, or an interactive install) — a choice, not a failure, so it keeps a zero exit code.
// `failed` means the agent or a package install broke; the run must not claim success or exit 0.
// `waiting` is a custom subdomain that is not active yet: nothing is broken, but the step is not done.
export type IntegrateOutcome = 'completed' | 'skipped' | 'waiting' | 'failed'

// Top-level integration flow for a single command invocation: provision env keys, apply one Get
// Started step for `root`, then keep going one step at a time for as long as the user says so.
// Shared by `integrate` and the onboarding chain. Runs in whatever repo it's pointed at; it never
// assumes a particular layout. The CLI adds no closing guidance of its own — the Get Started skill
// the agent follows already tells the user how to verify each step.
export async function integrateProject(
  root: string,
  opts: { yes?: boolean; subdomain?: string; useCases?: UseCase[] } = {}
): Promise<IntegrateOutcome> {
  let outcome: IntegrateOutcome
  // Steps the user has taken (or declined) this run, plus what the repo already shows. Once a step
  // is behind us it drops out of the menu.
  const done = new Set<NextStep | 'install'>()
  let audited = false
  // The use cases chosen up front, handed to every agent run so each step follows their skills.
  let chosen: UseCase[] = []
  let mcpConnected = false
  let mcpOffered = true
  // The other half of the app, when a step this run was pointed at another repo.
  let backendRepo: string | undefined
  let frontendRepo: string | undefined
  const unfinished = opts.subdomain ? undefined : pendingSubdomainSetup(root)
  const subdomainStep = (hostname: string) => runSubdomainStep(root, hostname, applySubdomainStep, { yes: opts.yes })
  if (opts.subdomain) {
    // Direct entry: start or resume the custom subdomain step for this hostname, nothing else.
    recordWizardStep('subdomain')
    outcome = await provisionThen(root, () => subdomainStep(normalizeHostname(opts.subdomain!)))
    done.add('proxy')
  } else if (unfinished && !opts.yes && !autoYes() && (await askResumeSubdomain(unfinished.hostname))) {
    recordWizardStep('resume')
    outcome = await provisionThen(root, () => subdomainStep(unfinished.hostname))
    done.add('proxy')
  } else {
    // Declining the resume is a decision: stop offering it.
    if (unfinished && !opts.yes && !autoYes()) {
      clearPendingSubdomainSetup(root)
      recordWizardStep('resume_declined')
    }
    const progress = integrationProgress(root)
    // Asked up front even without a backend: the frontend install differs per use case (which
    // action to identify on, what to tag), though the protection itself lands in the backend.
    // `--use-case` answers the setup question; it still applies under --yes and --ci.
    if (opts.useCases?.length) chosen = recordUseCases(opts.useCases)
    else if (!opts.yes && !autoYes()) chosen = await askUseCases()
    if (chosen.length && !progress.analysis.backend) {
      log.info('The protection for this use case lands in the backend: after this step, choose server-side verification and point at your backend to complete the setup.')
    }
    // Step 1 is behind us when the frontend has the SDK, or when there is no frontend and the backend
    // already verifies events. A verified backend next to an untouched frontend still starts at step 1.
    const started = progress.installed || (!progress.analysis.frontend && progress.server)
    if (started && !opts.yes && !autoYes()) {
      // Fingerprint is already in this repo: say which steps are done and ask what to do next,
      // instead of offering to "integrate" an app that is integrated.
      recordWizardStep('resume_steps')
      await provisionEnv(root)
      reportProgress(progress)
      if (progress.installed) done.add('install')
      if (progress.server) done.add('server')
      if (progress.proxy) done.add('proxy')
      if (chosen.length) {
        // The install is done, but not for this use case: the agent brings the parts this repo has
        // in line with it before the menu. The tick is the go-ahead, like a menu pick.
        outcome = await applyIntegration(root, { yes: true, step: USE_CASE_AUDIT_STEP, useCases: chosen })
      } else {
        outcome = 'completed'
        audited = true
      }
    } else {
      recordWizardStep('install')
      // A use case lives in the server check, so with a backend here both quick-start steps land
      // in one run: a menu after the frontend install alone would offer "server-side verification"
      // with nothing use-case-specific on screen yet.
      const bothSteps = chosen.length > 0 && Boolean(progress.analysis.frontend && progress.analysis.backend)
      outcome = await provisionAndApply(root, { yes: opts.yes, useCases: chosen, step: bothSteps ? USE_CASE_FIRST_STEP : undefined })
      if (bothSteps) done.add('server')
    }
  }
  // Scripted runs (--yes, --ci) get exactly one step — auto-continuing would loop until the
  // checklist ran dry.
  if (opts.yes || autoYes()) return outcome

  while (outcome === 'completed') {
    const analysis = analyzeRepo(root)
    // The frontend step is for a backend-only repo, whose check has no event ID to verify
    // yet; a repo with a frontend installs it as step 1 and an empty one has nothing to send to.
    if (analysis.frontend || !analysis.backend) done.add('frontend')
    if (analysis.backend && usesServerSdk(analysis.backend)) done.add('server')
    if (analysis.frontend && usesConfiguredEndpoint(analysis.frontend)) done.add('proxy')
    const next = await askNextStep(done, {
      afterAudit: audited,
      serverName: serverStepName(analysis, chosen),
      // Checked last: a direct subdomain run never needs the skills checkout.
      offerUseCase: !chosen.length && done.has('server') && useCases().length > 0,
      offerMcp: mcpOffered,
      testHint: !mcpConnected,
    })
    audited = false
    recordWizardStep(next === 'proxy' ? 'subdomain' : next)
    if (next === 'stop') break
    // Not an integration step: nothing to test afterwards, so the menu comes straight back.
    mcpConnected = next === 'mcp'
    if (next === 'mcp') {
      mcpOffered = false
      await connectMcp()
      continue
    }
    // `more` stays on offer: each pick is one remaining step, until the audit finds nothing left.
    if (next !== 'more') done.add(next)
    // The other half of the app may live in another repo: the backend for server-side
    // verification, the frontend that sends the event ID for a backend-only repo.
    if (next === 'server' && !analysis.backend) {
      const backend = await askBackendPath()
      if (backend) {
        backendRepo = backend
        // A second chance for whoever picked no use case up front; a pick made then stands.
        if (!chosen.length) chosen = await askUseCases()
        // The frontend here landed in an earlier run: the server step gets it too, so the form it
        // wired sends the event ID to the route the step protects.
        // Typing the path is the go-ahead; no second "integrate this repo?".
        outcome = await provisionAndApply(backend, { yes: true, step: NEXT_STEPS.server.step, useCases: chosen, frontend: analysis.frontend?.dir })
      }
      continue
    }
    if (next === 'frontend') {
      const frontend = await askFrontendPath()
      if (frontend) {
        frontendRepo = frontend
        // This backend goes along: the step sends the event ID to the route here that checks it.
        outcome = await provisionAndApply(frontend, { yes: true, step: NEXT_STEPS.frontend.step, useCases: chosen, backend: root })
      }
      continue
    }
    if (next === 'use_case') {
      // Basic was chosen up front: the setup question comes back, and a tick brings the finished
      // install in line with the use case. The audit runs where the server check lives, with the
      // other half alongside as for the server step; "Basic installation" leaves things as they are.
      chosen = await askUseCases()
      if (chosen.length) {
        outcome = backendRepo
          ? await provisionAndApply(backendRepo, { yes: true, step: USE_CASE_AUDIT_STEP, useCases: chosen, frontend: analysis.frontend?.dir })
          : await applyIntegration(root, { yes: true, step: USE_CASE_AUDIT_STEP, useCases: chosen, frontend: frontendRepo })
      }
      continue
    }
    outcome =
      next === 'proxy'
        ? await subdomainStep(await askSubdomainHostname())
        : await applyIntegration(root, { yes: true, step: NEXT_STEPS[next].step, useCases: chosen })
  }
  return outcome
}

function applySubdomainStep(root: string, hostname: string): Promise<IntegrateOutcome> {
  return applyIntegration(root, { yes: true, step: NEXT_STEPS.proxy.step, subdomain: hostname })
}

async function provisionThen(root: string, next: () => Promise<IntegrateOutcome>): Promise<IntegrateOutcome> {
  if (analyzeRepo(root).hasFrontendSkill) {
    log.step('Set up environment variables')
    await provisionForRepo(root)
  }
  return next()
}

// What the repo already shows of the Get Started checklist: the install (step 1) once the frontend
// imports a client SDK, server-side verification (step 2) once the backend imports the server SDK,
// the custom subdomain (step 3) once the frontend references the configured endpoint.
interface IntegrationProgress {
  analysis: RepoAnalysis
  installed: boolean
  server: boolean
  proxy: boolean
}

function integrationProgress(root: string): IntegrationProgress {
  const analysis = analyzeRepo(root)
  return {
    analysis,
    installed: Boolean(analysis.frontend && usesClientSdk(analysis.frontend)),
    server: Boolean(analysis.backend && usesServerSdk(analysis.backend)),
    proxy: Boolean(analysis.frontend && usesConfiguredEndpoint(analysis.frontend)),
  }
}

// `◇ Get Started progress`: what is done, where, and what is left — so the first question the user
// sees on a repo that already has Fingerprint is "what's next?", not "integrate?".
function reportProgress({ analysis, installed, server, proxy }: IntegrationProgress): void {
  const where = (app: DetectedApp) => (app.rel === '.' ? 'this app' : app.rel)
  log.step('Get Started progress')
  if (installed && analysis.frontend) log.success(`Fingerprint is installed in ${where(analysis.frontend)}`)
  if (server && analysis.backend) log.success(`Server-side verification is set up in ${where(analysis.backend)}`)
  if (proxy) log.success('The agent is served from your custom subdomain')
  const remaining = [
    ...(server ? [] : ['server-side verification']),
    ...(proxy ? [] : ['a custom subdomain against ad blockers']),
    'rules, tagging and request filtering',
  ]
  log.info(`Remaining: ${remaining.join(', then ')}.`)
}

// A repo that already has Fingerprint, set up before the use case was chosen: make what is there
// serve it, in whichever halves this repo has.
const USE_CASE_AUDIT_STEP =
  'Apply the chosen use cases to the existing integration: in the frontend, the action each use case names identifies on submit with its linkedId and tag and sends the event_id to the backend; in the backend, the gate and the use case\'s pattern logic run on that route. Add or edit what is missing; the install and server-side verification are otherwise done'

// The steps the CLI can offer after one lands. `step` is what the agent is told to do.
type NextStep = 'frontend' | 'server' | 'use_case' | 'proxy' | 'more'
const NEXT_STEPS: Record<NextStep, { name: string; step: string; activity: string }> = {
  frontend: {
    name: 'Set up identification in your frontend (the protection needs it to work)',
    activity: 'Installing Fingerprint in the frontend',
    step: 'Quick start step 1 — install Fingerprint in this frontend and send the event_id to the backend with every protected request (login, signup, checkout, ...): the backend already verifies events with the Server API',
  },
  server: {
    name: 'Set up server-side verification to protect your app with device-based signals',
    activity: 'Setting up server-side verification',
    step: 'Quick start step 2 — access detailed insights: verify the event server-side with the Server API',
  },
  use_case: {
    name: 'Set up for a specific use case (account takeover, coupon abuse, ...)',
    activity: 'Applying the use cases to the existing integration',
    step: USE_CASE_AUDIT_STEP,
  },
  proxy: {
    name: 'Protect against ad blockers with a custom subdomain',
    activity: 'Working on the custom subdomain',
    step: 'Quick start step 3 — protect against ad blockers: custom subdomain / proxy integration',
  },
  more: {
    name: 'Continue with the remaining steps (rules, tagging, request filtering)',
    activity: 'Continuing the integration checklist',
    step: 'the next unfinished checklist step (rules, tagging, request filtering)',
  },
}

// The first run of a use-case setup in a repo with a backend: install and server-side verification
// together, so the use case's server check is in place before the user is asked what's next.
const USE_CASE_FIRST_STEP =
  'Quick start steps 1 and 2 together — install Fingerprint in the frontend and verify the event server-side with the Server API, applying the use-case skill in both'

// What the server-side step is called in the menu: in a repo without a backend it lives in
// another repo, and with a use case it is what completes the use case.
function serverStepName(analysis: RepoAnalysis, chosen: UseCase[]): string {
  const where = analysis.backend ? '' : ' in your backend repo'
  const why = chosen.length ? 'to complete the setup' : 'to protect your app with device-based signals'
  return `Set up server-side verification${where} ${why}`
}

function stepActivity(step?: string): string {
  return Object.values(NEXT_STEPS).find((next) => next.step === step)?.activity ?? 'Setting up Fingerprint'
}

// The user sets the pace: test the step that just landed, then pick the next one. The quick-start
// steps are offered by name; the remaining checklist (rules, tagging, request filtering) once
// server-side verification is in place — the subdomain can be skipped, it must not block the rest.
// `afterAudit`: the menu follows the progress report, not a step the user should test first.
// `offerUseCase`: a basic installation can still be set up for a use case once server-side
// verification, which it would change, is in place.
async function askNextStep(
  done: Set<NextStep | 'install'>,
  opts: { afterAudit?: boolean; serverName?: string; offerUseCase: boolean; offerMcp: boolean; testHint: boolean }
): Promise<NextStep | 'mcp' | 'stop'> {
  const { afterAudit = false, serverName = NEXT_STEPS.server.name } = opts
  const offered = (Object.keys(NEXT_STEPS) as NextStep[]).filter(
    (s) => !done.has(s) && (s === 'more' ? done.has('server') : s === 'use_case' ? opts.offerUseCase : true)
  )
  if (opts.testHint && !afterAudit) {
    log.line()
    log.info('Test this step now — start your dev server and check the result described above — then choose what to do next.')
  }
  return select<NextStep | 'mcp' | 'stop'>({
    message: "What's next?",
    choices: [
      ...offered.map((s) => ({ name: s === 'server' ? serverName : NEXT_STEPS[s].name, value: s })),
      ...(opts.offerMcp ? [{ name: 'Connect Fingerprint to your coding agent (MCP)', value: 'mcp' as const }] : []),
      { name: 'Stop here for now (run fingerprint again to continue later)', value: 'stop' },
    ],
  })
}

// Which use cases to set Fingerprint up for, grouped as the docs group them. The entries come from
// the `use-case` skills in the skills repo, so the question only exists once one has shipped.
async function askUseCases(): Promise<UseCase[]> {
  const all = useCases()
  if (!all.length) return []
  // One question: the basic installation first and ticked by default, the use cases under it;
  // ticking a use case unticks it (see setupPrompt).
  const chosen = await setupPrompt<UseCase>({
    message: 'How should Fingerprint be set up in this repo? (space to tick one or more, Enter to confirm)',
    basic: { name: 'Basic installation', value: null, description: 'Identification and server-side verification; use cases can be added later.' },
    choices: [...new Set(all.map((u) => u.group))].flatMap((group) => [
      new Separator(`── ${group} ──`),
      ...all.filter((u) => u.group === group).map((u) => ({ name: u.title, value: u, description: u.summary })),
    ]),
  })
  return recordUseCases(chosen)
}

function recordUseCases(chosen: UseCase[]): UseCase[] {
  recordWizardStep(chosen.length ? 'use_case' : 'basic')
  // Ids only — which use cases people pick decides which pattern skill gets attention next.
  if (chosen.length) addRunProperties({ use_cases: chosen.map((u) => u.id).join(',') })
  return chosen
}

// Where the backend lives, or undefined to skip the step. Relative paths resolve from the shell's
// cwd, like --path.
async function askBackendPath(): Promise<string | undefined> {
  const path = (await input({ message: 'Server-side verification needs a backend. Path to your backend repo (Enter to skip):' })).trim()
  return path ? resolve(path) : undefined
}

async function askFrontendPath(): Promise<string | undefined> {
  const path = (await input({ message: 'The backend needs an event ID from the frontend. Path to your frontend repo (Enter to skip):' })).trim()
  return path ? resolve(path) : undefined
}

// Step 2 is in place once the backend's code imports the server SDK. The dependency alone isn't
// enough: step 1 installs every skill's packages, into the same manifest when one app has both halves.
// Import syntax only, with comments stripped first: the package name also turns up in install
// instructions and commented-out code.
const SERVER_SDK_IMPORT = /(?<![\w.$])(?:from|import|require)\s*\(?\s*['"]@fingerprint\/node-sdk['"]|^\s*(?:import|from)\s+fingerprint_server_sdk\b/m
const JS_COMMENT = /\/\*[\s\S]*?\*\/|\/\/.*$/gm
const PY_COMMENT = /"""[\s\S]*?"""|'''[\s\S]*?'''|#.*$/gm

// Step 1 is in place once the frontend's code imports a client SDK (@fingerprint/react, /vue,
// /agent, …): the package in the manifest alone could be a leftover install.
const CLIENT_SDK_IMPORT = /(?<![\w.$])(?:from|import|require)\s*\(?\s*['"]@fingerprint\/(?!node-sdk['"])[\w-]+['"]/m

function usesClientSdk(app: DetectedApp): boolean {
  try {
    return sourceFiles(app.dir).some((file) => {
      try {
        return CLIENT_SDK_IMPORT.test(readFileSync(file, 'utf8').replace(JS_COMMENT, ''))
      } catch {
        return false
      }
    })
  } catch {
    return false
  }
}

function usesServerSdk(app: DetectedApp): boolean {
  try {
    return sourceFiles(app.dir).some(importsServerSdk)
  } catch {
    return false
  }
}

// One unreadable file (a dangling symlink) is a miss, not a reason to skip the rest.
function importsServerSdk(file: string): boolean {
  try {
    const code = readFileSync(file, 'utf8').replace(file.endsWith('.py') ? PY_COMMENT : JS_COMMENT, '')
    return SERVER_SDK_IMPORT.test(code)
  } catch {
    return false
  }
}

// Step 3 is in place once the frontend's code references the endpoint variable the CLI wrote. The
// variable alone isn't enough: the CLI writes it when the subdomain goes active, before the agent
// has necessarily wired it into the provider options.
function usesConfiguredEndpoint(app: DetectedApp): boolean {
  const configured = configuredEndpoint(app)
  if (!configured) return false
  try {
    return sourceFiles(app.dir).some((file) => readFileSync(file, 'utf8').includes(configured.envVar))
  } catch {
    return false
  }
}

const SOURCE_FILE = /\.(py|[cm]?[jt]sx?|vue|svelte|astro)$/

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (IGNORE_DIRS.has(entry.name) || entry.name.startsWith('.')) return []
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return sourceFiles(path)
    return SOURCE_FILE.test(entry.name) ? [path] : []
  })
}

// Provision the repo's .env keys, then apply the integration. (Provisioning is host-side so the
// secret never reaches the agent; see provision.ts.)
async function provisionAndApply(
  root: string,
  opts: { yes?: boolean; step?: string; useCases?: UseCase[]; frontend?: string; backend?: string }
): Promise<IntegrateOutcome> {
  await provisionEnv(root)
  return applyIntegration(root, opts)
}

async function provisionEnv(root: string): Promise<void> {
  log.step('Set up environment variables')
  const { needsDotenv } = await provisionForRepo(root)
  if (needsDotenv.length) {
    log.warn(`Make sure these backend(s) load .env (dotenv): ${needsDotenv.map((a) => a.rel).join(', ')}`)
  }
}

// Offer to apply the integration for the repo at `root` (after env has been provisioned),
// then run the agent, so the flow is continuous: set up env → "integrate this repo?" → apply.
// `step` names one checklist step for the agent to do; without it the agent's audit picks.
// `frontend` / `backend`: the other half of the app in another repo, which the agent may read and edit.
async function applyIntegration(
  root: string,
  opts: { yes?: boolean; step?: string; subdomain?: string; useCases?: UseCase[]; frontend?: string; backend?: string } = {}
): Promise<IntegrateOutcome> {
  const analysis = analyzeRepo(root)

  // No curated skill for this stack. If we still detected a frontend/backend, fall back to a
  // best-effort, docs-researched integration instead of giving up.
  if (!analysis.skills.length) {
    if (!analysis.frontend && !analysis.backend) {
      log.info('No Fingerprint integration is available for this stack yet.')
      return 'skipped'
    }
    const stack = [analysis.frontend?.framework, analysis.backend && backendLabel(analysis.backend)]
      .filter(Boolean)
      .join(' + ')
    log.warn(`No curated skill for this stack (${stack}).`)
    const proceed =
      opts.yes ||
      autoYes() ||
      (await confirm({
        message: 'Attempt an experimental, docs-based integration? (researches Fingerprint docs, then edits files)',
        default: true,
      }))
    if (!proceed) return 'skipped'

    log.step('Researching Fingerprint docs and applying integration')
    return runAgentFromDocs(analysis)
  }

  // Read per run, so every step's prompt gets them. A placeholder key would ship a broken page.
  const inline = await inlineValuesFor(analysis.frontend)
  if (inline && !inline.publicKey) {
    log.error('This workspace has no enabled public API key to write into the page. Create one in the dashboard, then rerun.')
    markFailure('no_public_key')
    process.exitCode = 1
    return 'failed'
  }

  const proceed =
    opts.yes ||
    autoYes() ||
    (await confirm({ message: `Integrate Fingerprint into this repo (${analysis.skills.join(' + ')})? (edits files)`, default: true }))
  if (!proceed) return 'skipped'

  // The subdomain step says what is happening to the subdomain; "applying" would suggest the
  // integration is being redone.
  if (opts.subdomain) log.step(`Updating your app to use ${opts.subdomain}`)
  else log.step(stepActivity(opts.step))
  return runAgent(analysis, opts.step, opts.subdomain, inline, opts.useCases, opts.frontend, opts.backend)
}

// The Get Started orchestrator skill. It audits the repo, reports the checklist, and dispatches to
// the framework and feature skills for the steps that are not done — which steps, in what order,
// and how to verify each live there, not in a hand-rolled prompt.
const GET_STARTED_SKILL = 'fingerprint-get-started'

export async function runAgent(
  analysis: RepoAnalysis,
  step?: string,
  subdomain?: string,
  inline?: InlineValues,
  chosen: UseCase[] = [],
  frontend?: string,
  backend?: string
): Promise<IntegrateOutcome> {
  if (!analysis.skills.length) throw new Error('No matching skill to apply.')

  const llm = await resolveLlmConfig()
  // The orchestrator drives; the detected framework skills, the feature skills for the later
  // checklist steps, and the pattern skills behind the chosen use cases are what it can delegate to.
  const ids = [
    ...new Set([GET_STARTED_SKILL, ...analysis.skills, ...getStartedSkills(), ...chosen.flatMap((u) => [u.skill, ...u.requires])]),
  ]

  // Install skills into the repo's .claude/skills/ so the agent reads them on demand,
  // rather than us stuffing their full text into the prompt every turn.
  installSkills(analysis.root, ids)
  const metas = ids.map(skillMeta)

  const endpointVar = analysis.frontend ? conventionFor(analysis.frontend).endpointVar : undefined
  // Outside the subdomain step, tell the agent about an endpoint the CLI already wrote: it cannot
  // read .env, and without this it audits step 3 as not done and asks the user to add the variable.
  const configured = analysis.frontend && !subdomain ? configuredEndpoint(analysis.frontend) : undefined
  const otherRepo = frontend ?? backend
  const response = query({
    prompt: buildGetStartedPrompt(analysis, step, subdomain, endpointVar, inline, configured, chosen, frontend, backend),
    options: {
      model: llm.model,
      env: llm.env,
      cwd: analysis.root,
      ...(otherRepo ? { additionalDirectories: [otherRepo] } : {}),
      systemPrompt: SYSTEM_PROMPT,
      settingSources: ['project'], // discover .claude/skills/
      skills: ids, // load only the skills we installed, not any others already in the repo
      ...permissionOptions(['Skill']),
    },
  })

  const run = await runAgentTurn(response, subdomain ? 'Working on the custom subdomain' : stepActivity(step))
  if (!run.ok) {
    markFailure('agent_failed')
    process.exitCode = 1
    return 'failed'
  }

  const installed = await installOrFail(analysis, metas)
  // The agent's final message — what changed and how to verify it — goes after the install output,
  // so it is what the user is reading when asked what to do next.
  if (run.text) log.info(renderMarkdown(run.text))
  if (installed === 'failed') {
    markFailure('install_failed')
    log.warn('The code changes were applied, but package installs failed — the integration cannot run until they are installed (see above).')
    process.exitCode = 1
    return 'failed'
  }
  // In the subdomain step the CLI reports completion after provisioning the endpoint.
  if (step !== NEXT_STEPS.proxy.step) log.success('Agent finished applying the integration.')
  return installed
}

// Drive the agent's message stream to completion. In default mode this shows a live spinner with
// the current high-level activity (the per-step tool calls are hidden); verbose mode, `--ci`, and
// non-TTY (piped/redirected) contexts skip the spinner — its multi-line redraw only works on a live
// TTY — and rely on the streamed/teed log lines instead. `text` is the agent's final message, for
// the caller to print once its own output (package installs) is done; unset when --verbose already
// streamed it.
type AgentRun = { ok: boolean; text?: string }

async function runAgentTurn(response: unknown, message: string) {
  try {
    return await consume(response, message)
  } catch (err) {
    markFailure('agent_failed', err)
    throw err
  }
}

async function installOrFail(analysis: RepoAnalysis, skills: SkillMeta[]) {
  try {
    return await installPackages(analysis, skills)
  } catch (err) {
    markFailure('install_failed', err)
    throw err
  }
}

async function consume(response: unknown, initialMessage: string): Promise<AgentRun> {
  const spinner = !isVerbose() && process.stdout.isTTY && !isCi() ? new Spinner() : null
  spinner?.start(initialMessage)
  let run: AgentRun = { ok: false }
  try {
    for await (const msg of response as AsyncIterable<any>) {
      const result = handleMessage(msg, spinner)
      if (result) run = result
    }
  } finally {
    spinner?.stop()
  }
  return run
}

const SYSTEM_PROMPT = [
  'You are the Fingerprint integration wizard. Follow .claude/skills/fingerprint-get-started/SKILL.md;',
  'the skills it dispatches to are installed alongside it under .claude/skills/.',
  '',
  'Rules:',
  '- Make minimal, focused changes; match the existing code style.',
  '- The secret key is server-side only; never reference it in frontend code.',
  '- Do NOT read or print .env. Reference keys by env-var name only.',
  '- The CLI owns custom subdomain creation, DNS verification and activation. Never ask for a',
  '  Management API key or try to manage subdomains. Without an active hostname supplied by the',
  '  CLI, leave endpoints unchanged; custom subdomains are set up in their own step from the menu.',
  '- Only edit application code. Do not run shell commands, install packages, or touch package',
  '  manifests, lockfiles or package-manager config — the CLI installs the required packages itself',
  '  after you finish. ("v4" in a skill is the Fingerprint platform, not an npm major version.)',
  '- Identification results use snake_case: visitor_id and event_id. visitorId and requestId are',
  '  v3 names and do not exist in v4.',
  '- Do not invent app surface: if the repo has no backend, no form, or no sensitive action,',
  "  integrate what's actually there and say what's missing — never scaffold one.",
].join('\n')

// The detected stack, as one phrase. One manifest can be both halves (react + express, or a
// framework that is its own server) — saying "frontend X and backend X at the same path" reads as
// two apps, so name it as one and let the agent look in a single place.
function describeStack(analysis: RepoAnalysis): string {
  const { frontend, backend } = analysis
  if (frontend && frontend === backend) {
    const halves = [frontend.framework, frontend.backendFramework].filter((f, i, all) => f && all.indexOf(f) === i)
    return `one app at ./${frontend.rel} serving both halves (${halves.join(' + ')})`
  }
  const fe = frontend ? `frontend (${frontend.framework}) at ./${frontend.rel}` : null
  const be = backend ? `backend (${backendLabel(backend)}) at ./${backend.rel}` : null
  return [fe, be].filter(Boolean).join(' and ')
}

// One checklist step per agent run: the one the user picked (`step`), or — on the first run — the
// first the audit shows is not done (install if Fingerprint isn't in the app yet, ...). How to do
// and verify it stays the skill's call; what comes next is the CLI's question to the user, so the
// agent must not pre-empt it. The rest of the prompt is the facts the agent can't read for itself:
// the CLI's stack detection, and where the provisioned keys live (it may not open .env).
function buildGetStartedPrompt(
  analysis: RepoAnalysis,
  step?: string,
  subdomain?: string,
  endpointVar?: string,
  inline?: InlineValues,
  configured?: { envVar: string; envFile: string; endpoint: string },
  chosen: UseCase[] = [],
  frontend?: string,
  backend?: string
): string {
  const publicVar = analysis.frontend ? conventionFor(analysis.frontend).publicVar : undefined
  return [
    step
      ? `Run the Fingerprint Get Started flow for this repository. Do only this step: ${step}.`
      : 'Run the Fingerprint Get Started flow for this repository, one step at a time: do only the first not-done checklist step this repo can do.',
    'Tell the user how to verify it, then stop. Do not announce or suggest what the next step is —',
    'the CLI asks the user about that.',
    `Detected: ${describeStack(analysis)}.`,
    // The use-case skills say what each step does differently (where to identify, what to tag,
    // what the server check does); the orchestrator reads them before every step.
    ...(chosen.length
      ? [
          `The user is setting up Fingerprint for: ${chosen.map((u) => `${u.title} (.claude/skills/${u.skill}/SKILL.md)`).join(', ')}.`,
          'Read those skills before this step and apply their guidance to it. Start from their tutorial',
          'defaults; do not enable signals or enforcement beyond what they recommend.',
          'In the backend, add the use case\'s code even when no route uses it yet: the bot + Suspect Score',
          'gate and the pattern logic (device binding, velocity limit, ...) as modules, wired into the',
          'matching route if the app has one; otherwise show the call in a comment, with its import',
          'commented out too so nothing unused is imported, and name the route that is missing. Never',
          'scaffold that route.',
        ]
      : []),
    // The frontend was installed in an earlier run, before this step and its use case were known.
    ...(frontend
      ? [
          `The frontend is a separate repo at ${frontend}, installed in an earlier run; you can read and edit`,
          `it (its skills are under ${frontend}/.claude/skills/). Check it as the orchestrator's step 2 says: the`,
          'form it wired sends its event_id to the route this step protects, and identifies on the action',
          'the use case names. Edit the frontend where it differs.',
        ]
      : []),
    // The backend this frontend is being brought in for: its route and field are there to read.
    ...(backend
      ? [
          `The backend is a separate repo at ${backend}, which already verifies events with the Server API; you can`,
          `read and edit it (its skills are under ${backend}/.claude/skills/). Read it to find the route that checks`,
          'the event_id and the field it reads it from, and send the event_id from here to that route in that',
          'field, on the action the use case names. Edit the backend where it differs.',
        ]
      : []),
    // A static site has no env file to point at, so the values go in the prompt instead — telling
    // it to read a bundler-prefixed variable that nothing defines is what leaves `undefined` in
    // the page.
    ...(inline
      ? [
          'The frontend has no build step and no env vars. Write these values directly into its code',
          `(both are public and ship in the page source): public API key ${inline.publicKey},`,
          `region '${inline.region}'.`,
          ...(analysis.backend ? ["The backend's .env is already provisioned: the secret key is in FINGERPRINT_SECRET_API_KEY."] : []),
        ]
      : [
          'The .env files are already provisioned: the public key is in',
          `${publicVar ?? 'a bundler-prefixed variable'}, the secret key in FINGERPRINT_SECRET_API_KEY.`,
        ]),
    ...(subdomain
      ? [
          `The CLI verified that the custom subdomain ${subdomain} is active. Only update the application's integration.`,
          'Skip the proxy skill\'s resource creation, DNS and verification steps; the CLI already completed them. Do not look up, create or verify subdomains.',
          endpointVar
            ? `Reference ${endpointVar} in the endpoints provider option; the CLI writes that variable to the env file itself, so do not edit .env or ask the user to.`
            : `Set endpoints to https://${subdomain} directly in the provider options.`,
        ]
      : []),
    ...(configured
      ? [
          `The CLI already set ${configured.envVar}=${configured.endpoint} in ${configured.envFile}; you cannot read .env, so take this as its value.`,
          `Quick start step 3 is done once the provider options reference ${configured.envVar}. Do not ask the user to add the variable.`,
        ]
      : []),
  ].join('\n')
}

// Fallback for stacks with no curated skill: the agent researches Fingerprint's docs and
// integrates based on the detected frameworks. Web tools are enabled so it can read the docs.
// No deterministic package install (we have no skill metadata) — it edits the manifest and
// reports the install command instead.
export async function runAgentFromDocs(analysis: RepoAnalysis): Promise<IntegrateOutcome> {
  const llm = await resolveLlmConfig()
  const response = query({
    prompt: buildDocsTaskPrompt(analysis),
    options: {
      model: llm.model,
      env: llm.env,
      cwd: analysis.root,
      systemPrompt: DOCS_SYSTEM_PROMPT,
      ...permissionOptions(['WebFetch', 'WebSearch']),
    },
  })

  const run = await runAgentTurn(response, 'Researching docs and applying the integration')
  if (!run.ok) {
    markFailure('agent_failed')
    process.exitCode = 1
    return 'failed'
  }
  if (run.text) log.info(renderMarkdown(run.text))
  log.success('Agent finished applying the integration.')
  log.warn('Experimental integration applied from docs — review the changes and install any dependencies it listed.')
  return 'completed'
}

const DOCS_SYSTEM_PROMPT = [
  'You are the Fingerprint integration wizard. No curated skill exists for this stack, so research',
  "Fingerprint's official documentation and integrate based on what you find.",
  '',
  '- Start at https://docs.fingerprint.com/llms.txt and follow the relevant links; prefer v4 docs over v3.',
  '- Use WebFetch/WebSearch to read the docs for the detected frontend and backend frameworks and find',
  '  the correct SDK/package and usage for each. If web access is unavailable, use your own knowledge',
  "  of Fingerprint's v4 SDKs.",
  '',
  'Rules:',
  '- Make minimal, focused changes; match the existing code style.',
  '- The secret key is server-side only; never reference it in frontend code.',
  '- Do NOT read or print .env. Reference keys by env-var name only (client: a bundler-prefixed public',
  '  key, e.g. VITE_/NEXT_PUBLIC_FINGERPRINT_PUBLIC_API_KEY; server: FINGERPRINT_SECRET_API_KEY).',
  '- You MAY add required dependencies to the package manifest (package.json / requirements.txt), but',
  '  do NOT run shell commands. List the exact install command(s) for the user at the end.',
  '- Do NOT guess version numbers. Use "latest" (or leave the range open) unless the docs state a',
  '  specific version — "v4" refers to the Fingerprint platform, not an npm package major version.',
  "- Protect the app's primary sensitive action (signup if present, else login): identify on the client,",
  '  send the event/request id, verify it server-side and block bots before completing the action.',
  '- When done, summarize the files you changed and the packages to install.',
].join('\n')

function buildDocsTaskPrompt(analysis: RepoAnalysis): string {
  const fe = analysis.frontend
    ? `frontend: ${analysis.frontend.framework} (${analysis.frontend.language}) at ./${analysis.frontend.rel}`
    : null
  const be = analysis.backend
    ? `backend: ${backendLabel(analysis.backend)} (${analysis.backend.language}) at ./${analysis.backend.rel}`
    : null
  return [
    'Integrate Fingerprint device intelligence into this repository by researching the docs.',
    `Detected ${[fe, be].filter(Boolean).join('; ')}.`,
    'Find the right Fingerprint SDK for each part from the docs, wire up client identification and',
    'server-side verification, and protect the primary sensitive action. The env files may already',
    'contain the public/secret keys under the standard variable names — use those names.',
  ].join('\n')
}

// Returns the run outcome on a final result message, undefined otherwise. Tool calls update the
// spinner's high-level activity (default mode) or stream as lines (--verbose).
function handleMessage(msg: any, spinner: Spinner | null): AgentRun | undefined {
  if (msg.type === 'assistant') {
    for (const block of msg.message?.content ?? []) {
      if (block.type === 'text' && block.text?.trim()) {
        const text = block.text.trim()
        // The agent's running commentary ("let me read…", audit notes, subagent reports) is for the
        // agent, not the user. Only --verbose streams it; otherwise it goes to the debug log (raw —
        // a log full of escape codes reads worse than the markdown) and the user sees the final
        // message alone, returned on the result below.
        if (isVerbose()) log.info(renderMarkdown(text))
        else debugLog(`info  ${text}`)
      }
      // Per-step tool calls (Read/Glob/Edit/...) are noisy; only stream them to the console with
      // --verbose. Otherwise update the spinner's high-level activity, and always tee the call to
      // the debug log so failed runs still leave a trail.
      else if (block.type === 'tool_use') {
        const detail = summarizeToolInput(block.name, block.input)
        if (isVerbose()) log.tool(block.name, detail)
        else {
          const activity = activityFor(block.name)
          if (activity) spinner?.setMessage(activity)
          debugLog(`tool  ${block.name}${detail ? ` ${detail}` : ''}`)
        }
      }
    }
    return undefined
  }
  if (msg.type === 'result') {
    spinner?.stop() // clear the live line before printing the final status
    // A result can carry subtype:'success' yet is_error:true (e.g. an API 429) — check both.
    if (msg.is_error || (msg.subtype && msg.subtype !== 'success')) {
      log.error(`Agent did not complete: ${msg.result ?? msg.subtype ?? 'unknown error'}`)
      return { ok: false }
    }
    // The final message is the one thing the user sees from the agent: what changed and how to
    // verify it. The caller prints it (after its package installs); --verbose already streamed it
    // as the last assistant block. The success line is the caller's too — announcing it here would
    // claim success before the install step can still fail.
    const text = typeof msg.result === 'string' ? msg.result.trim() : ''
    return { ok: true, text: !isVerbose() && text ? text : undefined }
  }
  return undefined
}

function summarizeToolInput(_name: string, input: any): string {
  if (!input) return ''
  if (input.file_path) return String(input.file_path)
  if (input.path) return String(input.path)
  if (input.pattern) return String(input.pattern)
  return ''
}

// Run one package-manager install, streaming its output live while also retaining it — the
// retained text is what lets the caller classify the failure (stdio:'inherit' would discard it).
function runPackageInstall(bin: string, args: string[], cwd: string): Promise<{ ok: boolean; output: string }> {
  return new Promise((resolve) => {
    const [command, commandArgs, shell] = packageManagerSpawn(bin, args)
    const child = spawn(command, commandArgs, { cwd, stdio: ['inherit', 'pipe', 'pipe'], ...shell })
    let output = ''
    child.stdout.on('data', (chunk: Buffer) => {
      output += chunk.toString()
      process.stdout.write(chunk)
    })
    child.stderr.on('data', (chunk: Buffer) => {
      output += chunk.toString()
      process.stderr.write(chunk)
    })
    child.on('error', (err) => resolve({ ok: false, output: `${output}${err.message}` }))
    child.on('close', (code) => resolve({ ok: code === 0, output }))
  })
}

// pnpm 10 refuses to run a dependency's install scripts until they're approved, and exits 1 even
// though the package itself was installed. From 10.5, `--allow-build=<name>` approves named packages
// on the same `add` and pnpm persists the approval. The CLI only ever installs Fingerprint's own
// packages and known peers (assertAllowedPackage), so approving exactly those is the tool vouching
// for its own vendor, not for arbitrary code. Older pnpm gets no flag and hits PNPM_BLOCKED_BUILDS.
function pnpmAllowBuildFlags(cwd: string, pkgs: string[]): string[] {
  try {
    // Through a shell, because on Windows pnpm is a .cmd shim that cannot be started directly.
    const version = execSync('pnpm --version', { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000 })
    const [major, minor] = version.trim().split('.').map(Number)
    if (!(major > 10 || (major === 10 && minor >= 5))) return []
  } catch {
    return []
  }
  return pkgs.map((p) => `--allow-build=${packageName(p)}`)
}

// The package's install scripts were skipped (pnpm < 10.5, or an approval the flag couldn't give).
// The package is installed and works without them for everything the CLI installs.
const PNPM_BLOCKED_BUILDS = /ERR_PNPM_IGNORED_BUILDS|Ignored build scripts/i

// Install each skill's packages into the app that needs them, using that app's package
// manager. Deterministic and host-side — the agent never gets a shell.
// `failed` (an install broke) is distinct from `skipped` (the user declined an interactive
// install — a choice, not a failure, so it must not fail the run).
async function installPackages(analysis: RepoAnalysis, skills: SkillMeta[]): Promise<IntegrateOutcome> {
  const appForRole: Record<string, DetectedApp | undefined> = {
    frontend: analysis.frontend,
    backend: analysis.backend,
    fullstack: analysis.frontend ?? analysis.backend,
  }
  let failed = false
  let skipped = false
  for (const skill of skills) {
    if (skill.packages.length === 0) continue
    skill.packages.forEach(assertAllowedPackage)
    const app = appForRole[skill.role] ?? analysis.frontend ?? analysis.backend
    if (!app) continue
    const jsPm = !['pip', 'poetry'].includes(app.packageManager ?? '')
    // A static site has no manifest to install into: the JS Agent skill loads the agent from the
    // CDN there, and an npm install would create the package.json (and node_modules) the project
    // deliberately doesn't have.
    if (jsPm && !existsSync(join(app.dir, 'package.json'))) {
      log.info(`No package.json in ${app.rel} — skipping install; the agent loads from the CDN instead.`)
      continue
    }
    const packages = [...new Set(skill.packages)]
    const missing = jsPm ? missingPackages(app, packages) : packages
    if (!missing.length) continue
    const [bin, sub] = installCommand(app.packageManager)
    // Missing npm-family packages use @latest; existing installations keep their versions.
    // pip/poetry don't use the @latest syntax.
    const pkgs = jsPm ? missing.map(pinLatest) : missing
    if (isInteractive()) {
      const ok = await confirm({ message: `Install ${pkgs.join(', ')} in ${app.rel}? (${bin} ${sub})`, default: true })
      if (!ok) {
        log.warn(`Skipped — install manually: ${bin} ${sub} ${pkgs.join(' ')} (in ${app.rel})`)
        skipped = true
        continue
      }
    }
    log.step(`Installing ${pkgs.join(', ')} in ${app.rel} (${bin})`)
    const flags = bin === 'pnpm' ? pnpmAllowBuildFlags(app.dir, pkgs) : []
    const result = await runPackageInstall(bin, [sub, ...flags, ...pkgs], app.dir)
    if (result.ok) {
      log.success(`Installed in ${app.rel}`)
    } else if (bin === 'pnpm' && PNPM_BLOCKED_BUILDS.test(result.output)) {
      log.success(`Installed in ${app.rel} — pnpm skipped the package's install scripts (optional).`)
      log.info(`  To run them: in ${app.rel}, pnpm approve-builds, then ${bin} ${sub} ${pkgs.join(' ')}`)
    } else {
      failed = true
      // The first failed install is the run's reported reason, with the tail of its output as the why.
      markFailure('install_failed', `${bin} ${sub} ${pkgs.join(' ')} failed in ${app.rel}: ${result.output.trim().slice(-300)}`)
      log.warn(`Install failed in ${app.rel} — run manually: ${bin} ${sub} ${pkgs.join(' ')}`)
    }
  }
  return failed ? 'failed' : skipped ? 'skipped' : 'completed'
}

// Append @latest to a package spec that has no version.
function pinLatest(pkg: string): string {
  return pkg.lastIndexOf('@') > 0 ? pkg : `${pkg}@latest`
}

function installCommand(pm?: string): [string, string] {
  switch (pm) {
    case 'pnpm':
      return ['pnpm', 'add']
    case 'yarn':
      return ['yarn', 'add']
    case 'bun':
      return ['bun', 'add']
    case 'poetry':
      return ['poetry', 'add']
    case 'pip':
      return ['pip', 'install']
    default:
      return ['npm', 'install']
  }
}
