import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startManagementApi, startGateway, makeHome, seedAuth, makeRepo, makeSkillsDir, addUseCaseSkill, runCli } from './helpers/harness.js'

// The integration is driven by the fingerprint-get-started orchestrator skill, not a hand-rolled
// prompt: the CLI installs the orchestrator alongside the detected framework skills, asks the agent
// to run the flow, and adds no guidance of its own afterwards — the skill covers how to verify.

let api
before(async () => {
  api = await startManagementApi()
})
after(async () => {
  await api.close()
})

test('integrate installs the orchestrator with the framework skills and lets it drive the run', async () => {
  const home = makeHome()
  seedAuth(home, api.url)
  const repo = makeRepo()
  const skillsDir = makeSkillsDir()
  const gw = await startGateway(join(repo, 'web', 'fingerprint.js'), '// integration\n')

  const res = await runCli(['integrate', '--yes'], {
    home,
    cwd: repo,
    env: { FINGERPRINT_SKILLS_DIR: skillsDir, FINGERPRINT_GATEWAY_URL: gw.url },
  })
  const bodies = gw.bodies()
  await gw.close()

  assert.equal(res.status, 0, res.stderr)
  const installed = readdirSync(join(repo, '.claude', 'skills')).sort()
  assert.deepEqual(installed, ['fingerprint-get-started', 'fingerprint-node', 'fingerprint-react'])
  // The agent is asked to run the orchestrator one step at a time; on the first run the CLI doesn't
  // pick the step. (Search every captured request — the SDK also makes internal calls, e.g. titling.)
  const requests = bodies.join('\n')
  assert.match(requests, /fingerprint-get-started/)
  assert.match(requests, /one step at a time/)
  assert.doesNotMatch(requests, /Quick start step 1|signup if present, else login/)
  // The CLI adds nothing after the agent: no verify section, no checklist, no "another project?".
  assert.doesNotMatch(res.stdout, /Verify it works|Get Started page|Next steps|another project/)
  // A scripted run (--yes) does exactly one step; it is never asked what's next.
  assert.doesNotMatch(res.stdout, /What's next/)
})

// Keys for the "What's next?" menu: Enter takes the first offered step; the last entry is "stop".
const FIRST = '\n'
const DOWN = '\x1b[B'
const SPACE = ' '
const UP = '\x1b[A'
// The select wraps, so UP from the first entry lands on the last one, "Stop here".
const STOP = `${UP}\n`
// The second menu, once it is on screen: the custom subdomain is its first entry, so it carries the
// pointer (with the highlight's colour codes in between). The question text itself is no marker —
// inquirer re-renders the answered first menu with "What's next?" too, and keys sent on that would
// land in whatever prompt comes before the second menu.
const SECOND_MENU = /❯ (\x1b\[[0-9;]*m)*Protect against ad blockers/

test('after a step the user picks the next one by name, and the agent is told to do exactly that step', async () => {
  const home = makeHome()
  seedAuth(home, api.url)
  const repo = makeRepo()
  const skillsDir = makeSkillsDir()
  const gw = await startGateway(join(repo, 'web', 'fingerprint.js'), '// integration\n')

  const res = await runCli(['integrate'], {
    home,
    cwd: repo,
    env: { FINGERPRINT_SKILLS_DIR: skillsDir, FINGERPRINT_GATEWAY_URL: gw.url },
    respond: [
      { when: /Integrate Fingerprint into this repo/, send: 'y\n' },
      // Step 1 landed; the first offer is server-side verification (the backend here has no SDK yet).
      { when: /What's next\?/, send: FIRST },
      // Server done → the menu is [custom subdomain, remaining steps, MCP, stop]; pick stop.
      { when: SECOND_MENU, send: STOP },
    ],
  })
  const requests = gw.bodies().join('\n')
  await gw.close()

  assert.equal(res.status, 0, res.stderr)
  assert.equal(res.stdout.match(/Setting up Fingerprint/g)?.length, 1, res.stdout)
  assert.match(res.stdout, /Setting up server-side verification/)
  assert.doesNotMatch(res.stdout, /Apply integration|Applying .* via fingerprint-get-started/)
  // The user is told to test before choosing, and the choice reaches the agent as an explicit step.
  assert.match(res.stdout, /Test this step now/)
  assert.match(res.stdout, /Set up server-side verification/)
  assert.match(requests, /Do only this step: Quick start step 2/)
  assert.match(requests, /Do not announce or suggest what the next step is/)
  // Both halves live here, so there is no backend to ask for.
  assert.doesNotMatch(res.stdout, /Path to your backend repo/)
})

test('choosing server-side verification in a frontend-only repo asks where the backend is and runs the flow there', async () => {
  const home = makeHome()
  seedAuth(home, api.url)
  const frontend = mkdtempSync(join(tmpdir(), 'fp-fe-'))
  writeFileSync(join(frontend, 'package.json'), JSON.stringify({ name: 'fe', dependencies: { react: '^18' } }))
  const backend = join(makeRepo(), 'api')
  const skillsDir = makeSkillsDir()
  const gw = await startGateway(join(frontend, 'fingerprint.js'), '// integration\n')

  const res = await runCli(['integrate'], {
    home,
    cwd: frontend,
    env: { FINGERPRINT_SKILLS_DIR: skillsDir, FINGERPRINT_GATEWAY_URL: gw.url },
    respond: [
      { when: /Integrate Fingerprint into this repo \(fingerprint-react\)/, send: 'y\n' },
      { when: /What's next\?/, send: FIRST }, // server-side verification
      { when: /Path to your backend repo/, send: `${backend}\n` },
      { when: SECOND_MENU, send: STOP }, // [custom subdomain, remaining steps, MCP, stop] → stop
    ],
  })
  await gw.close()

  assert.equal(res.status, 0, res.stderr)
  assert.match(res.stdout, /Setting up Fingerprint/)
  assert.match(res.stdout, /Setting up server-side verification/)
})

test('continuing the remaining checklist uses a specific heading and does not announce another install', async () => {
  const home = makeHome()
  seedAuth(home, api.url)
  const repo = makeRepo()
  writeFileSync(join(repo, 'api', 'server.js'), "import { Client } from '@fingerprint/node-sdk'\n")
  writeFileSync(join(repo, 'web', '.env'), 'VITE_FINGERPRINT_ENDPOINTS=https://metrics.example.com\n')
  const gw = await startGateway(join(repo, 'web', 'fingerprint.js'), 'const endpoints = import.meta.env.VITE_FINGERPRINT_ENDPOINTS\n')
  try {
    const res = await runCli(['integrate'], {
      home,
      cwd: repo,
      env: { FINGERPRINT_SKILLS_DIR: makeSkillsDir(), FINGERPRINT_GATEWAY_URL: gw.url },
      respond: [
        { when: /Integrate Fingerprint into this repo/, send: 'y\n' },
        { when: /What's next\?/, send: '\n' },
        { when: /Continuing the integration checklist[\s\S]*What's next\?/, send: STOP },
      ],
    })
    assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`)
    assert.equal(res.stdout.match(/Setting up Fingerprint/g)?.length, 1, res.stdout)
    assert.match(res.stdout, /Continuing the integration checklist/)
    assert.doesNotMatch(res.stdout, /Apply integration|Applying .* via fingerprint-get-started/)
    assert.match(gw.bodies().join('\n'), /Do only this step: the next unfinished checklist step/)
  } finally {
    await gw.close()
  }
})

// The CLI installs the backend skill's packages after step 1, so @fingerprint/node-sdk lands in the
// backend's package.json before any server code exists. That dependency must not count as step 2
// being done, or the menu silently drops server-side verification.
// Mentions that look like code aren't imports either.
for (const [file, source] of [
  ['index.js', '// TODO: npm install @fingerprint/node-sdk\n'],
  ['index.js', "// import { Client } from '@fingerprint/node-sdk'\n"],
  ['index.js', "/*\nconst sdk = require('@fingerprint/node-sdk')\n*/\n"],
  ['index.js', "myrequire('@fingerprint/node-sdk')\n"],
  ['main.py', '"""\nfrom fingerprint_server_sdk import Client\n"""\n'],
  ['main.py', '# import fingerprint_server_sdk\n'],
]) test(`a backend with only ${JSON.stringify(source.trim())} is still offered server-side verification`, async () => {
  const home = makeHome()
  seedAuth(home, api.url)
  const repo = makeRepo()
  const skillsDir = makeSkillsDir()
  writeFileSync(
    join(repo, 'api', 'package.json'),
    JSON.stringify({ name: 'api', dependencies: { express: '^4', '@fingerprint/node-sdk': '^1' } })
  )
  writeFileSync(join(repo, 'api', file), source)
  const gw = await startGateway(join(repo, 'web', 'fingerprint.js'), '// integration\n')

  const res = await runCli(['integrate'], {
    home,
    cwd: repo,
    env: { FINGERPRINT_SKILLS_DIR: skillsDir, FINGERPRINT_GATEWAY_URL: gw.url },
    respond: [
      { when: /Integrate Fingerprint into this repo/, send: 'y\n' },
      { when: /What's next\?/, send: FIRST },
      { when: SECOND_MENU, send: STOP }, // → stop
    ],
  })
  const requests = gw.bodies().join('\n')
  await gw.close()

  assert.equal(res.status, 0, res.stderr)
  assert.match(res.stdout, /Set up server-side verification/)
  assert.match(requests, /Do only this step: Quick start step 2/)
})

// The Python server SDK is imported as fingerprint_server_sdk, so a backend that already calls it
// counts as done and the menu goes straight to the custom subdomain.
test('a python backend that imports the server SDK is not offered server-side verification again', async () => {
  const home = makeHome()
  seedAuth(home, api.url)
  const repo = makeRepo()
  const skillsDir = makeSkillsDir()
  writeFileSync(join(repo, 'api', 'requirements.txt'), 'flask==3.0.0\n')
  writeFileSync(join(repo, 'api', 'main.py'), 'from fingerprint_server_sdk import Client\n')
  // Sorts before main.py: one unreadable file must not hide the import next to it.
  symlinkSync(join(repo, 'missing.py'), join(repo, 'api', 'broken.py'))
  rmSync(join(repo, 'api', 'package.json'))
  const gw = await startGateway(join(repo, 'web', 'fingerprint.js'), '// integration\n')

  const res = await runCli(['integrate'], {
    home,
    cwd: repo,
    env: { FINGERPRINT_SKILLS_DIR: skillsDir, FINGERPRINT_GATEWAY_URL: gw.url },
    respond: [
      { when: /Integrate Fingerprint into this repo/, send: 'y\n' },
      { when: SECOND_MENU, send: STOP }, // [custom subdomain, remaining steps, MCP, stop] → stop
    ],
  })
  await gw.close()

  assert.equal(res.status, 0, res.stderr)
  assert.doesNotMatch(res.stdout, /Set up server-side verification/)
})

// The use-case question exists once the skills repo has a `use-case` skill. Each lists the business
// use cases it covers; picking one installs that skill plus what it builds on, and every agent run
// of the session is told about the use case.
const ATO = {
  id: 'fingerprint-device-account-binding',
  useCases: [
    { id: 'account-takeover', title: 'Account Takeover', group: 'Protect your users', summary: 'Step up on unknown devices', requires: ['fingerprint-protect-action'] },
  ],
}

test('choosing a use case installs its skills and tells the agent about it on every step', async () => {
  const home = makeHome()
  seedAuth(home, api.url)
  const repo = makeRepo()
  const skillsDir = makeSkillsDir()
  addUseCaseSkill(skillsDir, 'fingerprint-protect-action', [])
  addUseCaseSkill(skillsDir, ATO.id, ATO.useCases)
  const gw = await startGateway(join(repo, 'web', 'fingerprint.js'), '// integration\n')

  const res = await runCli(['integrate'], {
    home,
    cwd: repo,
    env: { FINGERPRINT_SKILLS_DIR: skillsDir, FINGERPRINT_GATEWAY_URL: gw.url },
    respond: [
      { when: /How should Fingerprint be set up in this repo\?/, send: `${DOWN}${SPACE}\n` }, // tick the entry under "Basic installation": Account Takeover
      { when: /Integrate Fingerprint into this repo/, send: 'y\n' },
      // Install and server-side verification landed together, so the menu is [subdomain, remaining
      // steps, stop]; pick the remaining steps, then stop at the menu after that run.
      { when: /What's next\?/, send: `${DOWN}\n` },
      { when: /Continuing the integration checklist[\s\S]*❯ (\x1b\[[0-9;]*m)*Protect against ad blockers/, send: `${UP}\n` },
    ],
  })
  const bodies = gw.bodies()
  await gw.close()

  assert.equal(res.status, 0, res.stderr)
  // Ticking a use case unticks the basic entry: the list re-renders it unticked, and the answer
  // line names the use case alone. (The line's wrapping depends on the terminal width.)
  assert.match(res.stdout, /◯ Basic installation/)
  assert.doesNotMatch(res.stdout, /Basic installation, Account Takeover/)
  assert.match(res.stdout, /Protect your users/)
  const installed = readdirSync(join(repo, '.claude', 'skills')).sort()
  assert.deepEqual(installed, ['fingerprint-device-account-binding', 'fingerprint-get-started', 'fingerprint-node', 'fingerprint-protect-action', 'fingerprint-react'])
  // The use case lives in the server check, so the first run does both quick-start steps and the
  // menu never offers server-side verification on its own.
  assert.doesNotMatch(res.stdout, /Set up server-side verification/)
  const useCaseLine = /setting up Fingerprint for: Account Takeover \(\.claude\/skills\/fingerprint-device-account-binding\/SKILL\.md\)/
  assert.ok(bodies.some((b) => /Quick start steps 1 and 2 together/.test(b) && useCaseLine.test(b)), 'first run does both steps for the use case')
  assert.ok(bodies.some((b) => /next unfinished checklist step/.test(b) && useCaseLine.test(b)), 'a later step still names the use case')
})

test('--use-case answers the setup question, so a scripted run sets up that use case', async () => {
  const home = makeHome()
  seedAuth(home, api.url)
  const repo = makeRepo()
  const skillsDir = makeSkillsDir()
  addUseCaseSkill(skillsDir, 'fingerprint-protect-action', [])
  addUseCaseSkill(skillsDir, ATO.id, ATO.useCases)
  const gw = await startGateway(join(repo, 'web', 'fingerprint.js'), '// integration\n')

  // Case and repeats don't matter: an agent may copy the name as the page writes it.
  const res = await runCli(['integrate', '--yes', '--use-case', 'Account-Takeover, account-takeover'], {
    home,
    cwd: repo,
    env: { FINGERPRINT_SKILLS_DIR: skillsDir, FINGERPRINT_GATEWAY_URL: gw.url },
  })
  const bodies = gw.bodies()
  await gw.close()

  assert.equal(res.status, 0, res.stderr)
  assert.doesNotMatch(res.stdout, /How should Fingerprint be set up in this repo\?/)
  const installed = readdirSync(join(repo, '.claude', 'skills')).sort()
  assert.deepEqual(installed, ['fingerprint-device-account-binding', 'fingerprint-get-started', 'fingerprint-node', 'fingerprint-protect-action', 'fingerprint-react'])
  const useCaseLine = /setting up Fingerprint for: Account Takeover/
  assert.ok(bodies.some((b) => /Quick start steps 1 and 2 together/.test(b) && useCaseLine.test(b)), 'the run does both steps for the use case')
})

test('an unknown --use-case fails before sign-in and lists the valid ids', async () => {
  const home = makeHome()
  const repo = makeRepo()
  const skillsDir = makeSkillsDir()
  addUseCaseSkill(skillsDir, ATO.id, ATO.useCases)

  // Signed out on purpose: the bare command would otherwise go to sign-in first.
  const res = await runCli(['--use-case', 'promo-abuse'], { home, cwd: repo, env: { FINGERPRINT_SKILLS_DIR: skillsDir } })

  assert.equal(res.status, 1)
  assert.match(res.stderr, /Unknown use case "promo-abuse"\. Valid: account-takeover/)
  assert.doesNotMatch(res.stdout, /Do you already have a Fingerprint account|Opening your browser/)
})

test('--use-case is refused where there is no setup question to answer', async () => {
  const home = makeHome()
  seedAuth(home, api.url)
  const repo = makeRepo()

  const keys = await runCli(['keys', 'public', '--use-case', 'account-takeover'], { home, cwd: repo })
  assert.equal(keys.status, 1)
  assert.match(keys.stderr, /--use-case only works with `fingerprint` and `fingerprint integrate`/)

  const subdomain = await runCli(['integrate', '--subdomain', 'fp.example.com', '--use-case', 'account-takeover'], { home, cwd: repo })
  assert.equal(subdomain.status, 1)
  assert.match(subdomain.stderr, /--use-case and --subdomain can’t be combined/)
})

test('a frontend-only repo is asked about use cases up front and reminded that the backend completes it', async () => {
  const home = makeHome()
  seedAuth(home, api.url)
  const frontend = mkdtempSync(join(tmpdir(), 'fp-fe-'))
  writeFileSync(join(frontend, 'package.json'), JSON.stringify({ name: 'fe', dependencies: { react: '^18' } }))
  const backend = join(makeRepo(), 'api')
  const skillsDir = makeSkillsDir()
  addUseCaseSkill(skillsDir, 'fingerprint-protect-action', [])
  addUseCaseSkill(skillsDir, ATO.id, ATO.useCases)
  const gw = await startGateway(join(frontend, 'fingerprint.js'), '// integration\n')

  const res = await runCli(['integrate'], {
    home,
    cwd: frontend,
    env: { FINGERPRINT_SKILLS_DIR: skillsDir, FINGERPRINT_GATEWAY_URL: gw.url },
    respond: [
      { when: /How should Fingerprint be set up in this repo\?/, send: `${DOWN}${SPACE}\n` },
      { when: /Integrate Fingerprint into this repo \(fingerprint-react\)/, send: 'y\n' },
      { when: /What's next\?/, send: FIRST }, // server-side verification
      { when: /Path to your backend repo/, send: `${backend}\n` },
      { when: SECOND_MENU, send: `${UP}\n` }, // → stop
    ],
  })
  const bodies = gw.bodies()
  await gw.close()

  assert.equal(res.status, 0, res.stderr)
  assert.match(res.stdout, /lands in the backend: after this step, choose server-side verification/)
  // The menu says where the step lives and that it completes the use case.
  assert.match(res.stdout, /❯ (\x1b\[[0-9;]*m)*Set up server-side verification in your backend repo to complete the setup/)
  // Asked once, before the install: the pick made up front stands when the backend comes.
  assert.ok(res.stdout.lastIndexOf('How should Fingerprint be set up') < res.stdout.indexOf('Path to your backend repo'), res.stdout)
  const useCaseLine = /setting up Fingerprint for: Account Takeover/
  assert.ok(bodies.some((b) => /one step at a time/.test(b) && useCaseLine.test(b)), 'the frontend install names the use case')
  assert.ok(bodies.some((b) => /Quick start step 2/.test(b) && useCaseLine.test(b)), 'the backend step names the use case')
  // The frontend landed in an earlier run, so the backend step is told where it is and to bring
  // it in line.
  assert.ok(
    bodies.some((b) => /Quick start step 2/.test(b) && b.includes(`The frontend is a separate repo at ${realpathSync(frontend)}`)),
    'the backend step is told about the frontend'
  )
  assert.ok(readdirSync(join(backend, '.claude', 'skills')).includes('fingerprint-device-account-binding'))
})

test('a backend-only repo is offered its frontend first, so the backend gets an event ID to verify', async () => {
  const home = makeHome()
  seedAuth(home, api.url)
  const backend = join(makeRepo(), 'api')
  const frontend = mkdtempSync(join(tmpdir(), 'fp-fe-'))
  writeFileSync(join(frontend, 'package.json'), JSON.stringify({ name: 'fe', dependencies: { react: '^18' } }))
  const skillsDir = makeSkillsDir()
  addUseCaseSkill(skillsDir, 'fingerprint-protect-action', [])
  addUseCaseSkill(skillsDir, ATO.id, ATO.useCases)
  const gw = await startGateway(join(backend, 'server.js'), "import { Client } from '@fingerprint/node-sdk'\n")

  const res = await runCli(['integrate'], {
    home,
    cwd: backend,
    env: { FINGERPRINT_SKILLS_DIR: skillsDir, FINGERPRINT_GATEWAY_URL: gw.url },
    respond: [
      { when: /How should Fingerprint be set up in this repo\?/, send: `${DOWN}${SPACE}\n` },
      { when: /Integrate Fingerprint into this repo \(fingerprint-node\)/, send: 'y\n' },
      { when: /What's next\?/, send: FIRST }, // bring in the frontend
      { when: /Path to your frontend repo/, send: `${frontend}\n` },
      { when: SECOND_MENU, send: `${UP}\n` }, // → stop
    ],
  })
  const bodies = gw.bodies()
  await gw.close()

  assert.equal(res.status, 0, res.stderr)
  assert.match(res.stdout, /❯ (\x1b\[[0-9;]*m)*Set up identification in your frontend/)
  assert.match(res.stdout, /Installing Fingerprint in the frontend/)
  const useCaseLine = /setting up Fingerprint for: Account Takeover/
  assert.ok(bodies.some((b) => /Quick start step 1 — install Fingerprint in this frontend and send the event_id/.test(b) && useCaseLine.test(b)), 'the frontend step names the use case')
  // The backend repo goes along, so the step reads the route and field it checks instead of guessing.
  assert.ok(bodies.some((b) => /Quick start step 1 — install Fingerprint in this frontend/.test(b) && /The backend is a separate repo at /.test(b)), 'the frontend step is told where the backend is')
  assert.ok(readdirSync(join(frontend, '.claude', 'skills')).includes('fingerprint-device-account-binding'))
})

test('ticking "Basic installation" after a use case clears it: the basic integration runs', async () => {
  const home = makeHome()
  seedAuth(home, api.url)
  const repo = makeRepo()
  const skillsDir = makeSkillsDir()
  addUseCaseSkill(skillsDir, ATO.id, ATO.useCases)
  const gw = await startGateway(join(repo, 'web', 'fingerprint.js'), '// integration\n')

  const res = await runCli(['integrate'], {
    home,
    cwd: repo,
    env: { FINGERPRINT_SKILLS_DIR: skillsDir, FINGERPRINT_GATEWAY_URL: gw.url },
    respond: [
      // Tick Account Takeover, go back up to Basic installation and tick it.
      { when: /How should Fingerprint be set up in this repo\?/, send: `${DOWN}${SPACE}${UP}${SPACE}\n` },
      { when: /Integrate Fingerprint into this repo/, send: 'y\n' },
      { when: /What's next\?/, send: `${UP}\n` }, // → stop
    ],
  })
  const requests = gw.bodies().join('\n')
  await gw.close()

  assert.equal(res.status, 0, res.stderr)
  const installed = readdirSync(join(repo, '.claude', 'skills')).sort()
  assert.deepEqual(installed, ['fingerprint-get-started', 'fingerprint-node', 'fingerprint-react'])
  assert.doesNotMatch(requests, /setting up Fingerprint for/)
})

test('Enter on the default, "Basic installation", is the basic integration', async () => {
  const home = makeHome()
  seedAuth(home, api.url)
  const repo = makeRepo()
  const skillsDir = makeSkillsDir()
  addUseCaseSkill(skillsDir, ATO.id, ATO.useCases)
  const gw = await startGateway(join(repo, 'web', 'fingerprint.js'), '// integration\n')

  const res = await runCli(['integrate'], {
    home,
    cwd: repo,
    env: { FINGERPRINT_SKILLS_DIR: skillsDir, FINGERPRINT_GATEWAY_URL: gw.url },
    respond: [
      { when: /How should Fingerprint be set up in this repo\?/, send: '\n' },
      { when: /Integrate Fingerprint into this repo/, send: 'y\n' },
      { when: /What's next\?/, send: `${UP}\n` }, // → stop
    ],
  })
  const requests = gw.bodies().join('\n')
  await gw.close()

  assert.equal(res.status, 0, res.stderr)
  assert.match(res.stdout, /◉ (\x1b\[[0-9;]*m)*Basic installation/)
  const installed = readdirSync(join(repo, '.claude', 'skills')).sort()
  assert.deepEqual(installed, ['fingerprint-get-started', 'fingerprint-node', 'fingerprint-react'])
  assert.doesNotMatch(requests, /setting up Fingerprint for/)
})

// Basic up front is not final: once server-side verification is in place the menu offers the use
// cases, and a tick brings the finished install in line with the pick, as for an existing repo.
test('after a basic installation the menu offers a use case once the server step is done', async () => {
  const home = makeHome()
  seedAuth(home, api.url)
  const repo = makeRepo()
  const skillsDir = makeSkillsDir()
  addUseCaseSkill(skillsDir, 'fingerprint-protect-action', [])
  addUseCaseSkill(skillsDir, ATO.id, ATO.useCases)
  const gw = await startGateway(join(repo, 'web', 'fingerprint.js'), '// integration\n')
  const USE_CASE_ENTRY = /❯ (\x1b\[[0-9;]*m)*Set up for a specific use case/

  const res = await runCli(['integrate'], {
    home,
    cwd: repo,
    env: { FINGERPRINT_SKILLS_DIR: skillsDir, FINGERPRINT_GATEWAY_URL: gw.url },
    respond: [
      { when: /How should Fingerprint be set up in this repo\?/, send: '\n' }, // basic
      { when: /Integrate Fingerprint into this repo/, send: 'y\n' },
      { when: /What's next\?/, send: FIRST }, // server-side verification; no use-case entry yet
      // Server done → the use case comes first: [use case, custom subdomain, remaining steps, MCP, stop].
      { when: USE_CASE_ENTRY, send: '\n' },
      // The setup question again, once the menu pick is on screen: tick Account Takeover.
      { when: /Set up for a specific use case[\s\S]*How should Fingerprint be set up in this repo\?/, send: `${DOWN}${SPACE}\n` },
      { when: /Applying the use cases[\s\S]*What's next\?/, send: STOP },
    ],
  })
  const bodies = gw.bodies()
  await gw.close()

  assert.equal(res.status, 0, res.stderr)
  const afterServer = res.stdout.slice(res.stdout.indexOf('Setting up server-side verification'))
  assert.match(afterServer, /Set up for a specific use case \(account takeover, coupon abuse, \.\.\.\)/)
  assert.match(afterServer, /Applying the use cases to the existing integration/)
  assert.ok(
    bodies.some((b) => /Apply the chosen use cases to the existing integration/.test(b) && /setting up Fingerprint for: Account Takeover/.test(b)),
    'the agent is told to apply the use case to what is there'
  )
  assert.ok(readdirSync(join(repo, '.claude', 'skills')).includes('fingerprint-device-account-binding'))
  // Once set up for it, the menu no longer offers the use case.
  const afterAudit = res.stdout.slice(res.stdout.indexOf('Applying the use cases to the existing integration'))
  assert.doesNotMatch(afterAudit, /Set up for a specific use case/)
})

test('a repo that already has Fingerprint applies the chosen use case to what is there before the menu', async () => {
  const home = makeHome()
  seedAuth(home, api.url)
  const repo = makeRepo()
  writeFileSync(join(repo, 'web', 'app.jsx'), "import { useVisitorData } from '@fingerprint/react'\n")
  const skillsDir = makeSkillsDir()
  addUseCaseSkill(skillsDir, 'fingerprint-protect-action', [])
  addUseCaseSkill(skillsDir, ATO.id, ATO.useCases)
  const gw = await startGateway(join(repo, 'web', 'fingerprint.js'), '// integration\n')

  const res = await runCli(['integrate'], {
    home,
    cwd: repo,
    env: { FINGERPRINT_SKILLS_DIR: skillsDir, FINGERPRINT_GATEWAY_URL: gw.url },
    respond: [
      { when: /How should Fingerprint be set up in this repo\?/, send: `${DOWN}${SPACE}\n` },
      { when: /What's next\?/, send: `${UP}\n` }, // → stop
    ],
  })
  const bodies = gw.bodies()
  await gw.close()

  assert.equal(res.status, 0, res.stderr)
  assert.match(res.stdout, /Fingerprint is installed in web/)
  assert.match(res.stdout, /Applying the use cases to the existing integration/)
  assert.doesNotMatch(res.stdout, /Integrate Fingerprint into this repo/)
  assert.ok(
    bodies.some((b) => /Apply the chosen use cases to the existing integration/.test(b) && /setting up Fingerprint for: Account Takeover/.test(b)),
    'the agent is told to apply the use case to what is there'
  )
  assert.ok(readdirSync(join(repo, '.claude', 'skills')).includes('fingerprint-device-account-binding'))
})

test('a scripted run never asks about use cases', async () => {
  const home = makeHome()
  seedAuth(home, api.url)
  const repo = makeRepo()
  const skillsDir = makeSkillsDir()
  addUseCaseSkill(skillsDir, ATO.id, ATO.useCases)
  const gw = await startGateway(join(repo, 'web', 'fingerprint.js'), '// integration\n')

  const res = await runCli(['integrate', '--yes'], {
    home,
    cwd: repo,
    env: { FINGERPRINT_SKILLS_DIR: skillsDir, FINGERPRINT_GATEWAY_URL: gw.url },
  })
  await gw.close()

  assert.equal(res.status, 0, res.stderr)
  assert.doesNotMatch(res.stdout, /How should Fingerprint be set up/)
  const installed = readdirSync(join(repo, '.claude', 'skills')).sort()
  assert.deepEqual(installed, ['fingerprint-get-started', 'fingerprint-node', 'fingerprint-react'])
})
