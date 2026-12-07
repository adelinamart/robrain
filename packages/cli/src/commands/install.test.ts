import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import assert from 'node:assert/strict'

// installCommand resolves homedir() and RORY_API_BASE at import time — pin a
// hermetic HOME, a local stub Rory API, and an empty key env BEFORE the
// dynamic imports below. Runs under node --test, so this file owns its process.
const fakeHome = mkdtempSync(join(tmpdir(), 'robrain-install-'))
process.env.HOME = fakeHome
delete process.env.ROBRAIN_REPO
delete process.env.ANTHROPIC_API_KEY
delete process.env.OPENAI_API_KEY
delete process.env.VOYAGE_API_KEY
delete process.env.COHERE_API_KEY
delete process.env.EMBEDDING_PROVIDER
delete process.env.LLM_PROVIDER

// Fake robrain clone with a built sensing-mcp so prepareMcpBundles links it.
const fakeRepo = join(fakeHome, 'repo')
mkdirSync(join(fakeRepo, 'packages', 'sensing-mcp', 'dist'), { recursive: true })
writeFileSync(join(fakeRepo, 'packages', 'sensing-mcp', 'dist', 'index.js'), '// stub bundle\n')

// Claude Code detection: ~/.claude present, ~/.claude.json written by install.
mkdirSync(join(fakeHome, '.claude'), { recursive: true })

// Stub Rory Plans API. Provision deliberately returns NO embeddingProvider —
// the case the old cloud path answered with an interactive provider prompt.
const provisioned = {
  perceptionUrl:     'https://perception.roryplans.test',
  planningUrl:       'https://planning.roryplans.test',
  perceptionKey:     'cloud-perception-key',
  planningKey:       'cloud-planning-key',
  embeddingProvider: '',
}

type StubMode = 'ok' | 'plan_required'
let validateMode: StubMode = 'ok'
let provisionMode: StubMode = 'ok'

/** Install ids the stub received on /robrain/provision, in request order. */
const provisionInstallIds: Array<string | undefined> = []

function resetStubModes(): void {
  validateMode = 'ok'
  provisionMode = 'ok'
}

class ExitCalled extends Error {
  constructor(public readonly code: number | undefined) {
    super(`process.exit(${String(code)})`)
  }
}

function clearConfigForTest(): void {
  const configPath = join(fakeHome, '.robrain', 'config.json')
  rmSync(configPath, { force: true })
}

async function runInstallExpectExit(opts: {
  token: string
  editor: string
  repoRoot: string
  skipInitProject: boolean
}): Promise<{ code: number | undefined; output: string }> {
  const lines: string[] = []
  const originalLog = console.log
  const originalError = console.error
  const originalExit = process.exit
  console.log = (...args: unknown[]) => { lines.push(args.join(' ')) }
  console.error = (...args: unknown[]) => { lines.push(args.join(' ')) }
  ;(process as unknown as { exit: (code?: number) => never }).exit = (code?: number): never => {
    throw new ExitCalled(code)
  }
  try {
    await installCommand(opts)
  } catch (err) {
    if (err instanceof ExitCalled) return { code: err.code, output: lines.join('\n') }
    throw err
  } finally {
    console.log = originalLog
    console.error = originalError
    ;(process as unknown as { exit: (code?: number) => never }).exit = originalExit
  }
  return { code: 0, output: lines.join('\n') }
}

const stub = createServer((req, res) => {
  res.setHeader('content-type', 'application/json')
  if (req.url === '/robrain/auth/validate') {
    if (validateMode === 'plan_required') {
      res.statusCode = 402
      res.end(JSON.stringify({ error: 'plan_required', plan: 'free', required_plan: 'Pro', trial_available: true }))
      return
    }
    res.end(JSON.stringify({ email: 'ade@roryplans.ai', perceptionUrl: provisioned.perceptionUrl, planningUrl: provisioned.planningUrl }))
    return
  }
  if (req.url === '/robrain/provision') {
    const sent = req.headers['x-robrain-install-id']
    provisionInstallIds.push(Array.isArray(sent) ? sent[0] : sent)
    if (provisionMode === 'plan_required') {
      res.statusCode = 402
      res.end(JSON.stringify({ error: 'plan_required', plan: 'free', required_plan: 'Pro', trial_available: false }))
      return
    }
    res.end(JSON.stringify(provisioned))
    return
  }
  res.statusCode = 404
  res.end('{}')
})
await new Promise<void>(resolve => stub.listen(0, '127.0.0.1', resolve))
// Never let the stub (or its keep-alive sockets) hold the test process open.
stub.unref()
const address = stub.address()
assert.ok(address && typeof address === 'object')
process.env.RORY_API_BASE = `http://127.0.0.1:${address.port}`

const prompts = (await import('prompts')).default
const { installCommand, buildCloudMcpOptions } = await import('./install.js')

after(async () => {
  // fetch()'s keep-alive sockets outlive the requests — destroy them or
  // stub.close() waits forever and the test runner hangs.
  stub.closeAllConnections()
  await new Promise<void>(resolve => stub.close(() => resolve()))
  rmSync(fakeHome, { recursive: true, force: true })
})

describe('cloud install (thin client)', () => {
  it('stops with pricing/self-host guidance when auth says plan_required', async () => {
    resetStubModes()
    clearConfigForTest()
    validateMode = 'plan_required'

    const { code, output } = await runInstallExpectExit({
      token:           'test-token',
      editor:          'claude-code',
      repoRoot:        fakeRepo,
      skipInitProject: true,
    })

    assert.equal(code, 1)
    assert.match(output, /RoBrain cloud isn't included in your plan/)
    assert.match(output, /Try it free for 14 days/)
    assert.match(output, /https:\/\/roryplans\.ai\/pricing/)
    assert.match(output, /npx robrain up/)
    assert.equal(existsSync(join(fakeHome, '.robrain', 'config.json')), false)
    resetStubModes()
  })

  it('stops with plan guidance when provisioning says plan_required', async () => {
    resetStubModes()
    clearConfigForTest()
    provisionMode = 'plan_required'

    const { code, output } = await runInstallExpectExit({
      token:           'test-token',
      editor:          'claude-code',
      repoRoot:        fakeRepo,
      skipInitProject: true,
    })

    assert.equal(code, 1)
    assert.match(output, /RoBrain cloud isn't included in your plan/)
    assert.match(output, /Upgrade your plan:/)
    assert.match(output, /https:\/\/roryplans\.ai\/pricing/)
    assert.match(output, /npx robrain install --self-hosted/)
    assert.equal(existsSync(join(fakeHome, '.robrain', 'config.json')), false)
    resetStubModes()
  })

  it('completes without any embedding prompt and wires Sensing in thin mode', async () => {
    resetStubModes()
    // Hang-guard: if any prompt fires, it consumes this Error (prompts treats an
    // injected Error as a cancel) instead of blocking on stdin — and the config
    // assertions below then fail on the old prompt-path fallbacks.
    prompts.inject([new Error('unexpected prompt during cloud install')])

    await installCommand({
      token:           'test-token',
      editor:          'claude-code',
      repoRoot:        fakeRepo,
      skipInitProject: true,
    })

    // Editor config: thin env only — no LLM or embedding keys.
    const claudeJson = JSON.parse(readFileSync(join(fakeHome, '.claude.json'), 'utf8')) as {
      mcpServers: Record<string, { command: string; args: string[]; env: Record<string, string> }>
    }
    const sensing = claudeJson.mcpServers['robrain-sensing']
    assert.ok(sensing, 'robrain-sensing must be configured')
    assert.deepEqual(sensing.env, {
      ROBRAIN_MODE:       'cloud',
      PERCEPTION_API_URL: provisioned.perceptionUrl,
      PERCEPTION_API_KEY: provisioned.perceptionKey,
    })
    // Same launch as the repo .mcp.json entries init-project writes (Claude Code reads both).
    assert.equal(sensing.args[0], '--import')
    assert.match(sensing.args[1] ?? '', /^file:\/\/.*\/\.robrain\/mcp\/robrain-env\.mjs$/)
    assert.equal(sensing.args[2], join(fakeHome, '.robrain', 'mcp', 'sensing', 'dist', 'index.js'))
    // No Control bundle in the OSS tree — must not be registered.
    assert.equal(claudeJson.mcpServers['robrain-control'], undefined)

    // Local config: thin marker set, no embedding key stored.
    const config = JSON.parse(readFileSync(join(fakeHome, '.robrain', 'config.json'), 'utf8')) as Record<string, unknown>
    assert.equal(config.thin, true)
    assert.equal(config.token, 'test-token')
    assert.equal(config.email, 'ade@roryplans.ai')
    assert.equal(config.perceptionUrl, provisioned.perceptionUrl)
    assert.equal(config.embeddingKey, undefined)
    assert.equal(config.embeddingProvider, undefined)
    assert.equal(config.selfHosted, undefined)

    // Sensing bundle was materialized from the fake clone.
    assert.ok(existsSync(join(fakeHome, '.robrain', 'mcp', 'sensing', 'dist', 'index.js')))
  })

  it('asks for a per-machine key and reuses the same install id on reinstall', async () => {
    resetStubModes()
    clearConfigForTest()
    provisionInstallIds.length = 0
    const install = async (): Promise<void> => {
      prompts.inject([new Error('unexpected prompt during cloud install')])
      await installCommand({ token: 'test-token', editor: 'claude-code', repoRoot: fakeRepo, skipInitProject: true })
    }
    const savedId = (): unknown =>
      (JSON.parse(readFileSync(join(fakeHome, '.robrain', 'config.json'), 'utf8')) as Record<string, unknown>).installId

    await install()
    const first = provisionInstallIds[0]
    assert.match(first ?? '', /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
    assert.equal(savedId(), first)

    await install()
    assert.deepEqual(provisionInstallIds, [first, first])
    assert.equal(savedId(), first)
  })

  it('wires Copilot per repo: removes RoBrain from every VS Code profile\'s user-level mcp.json instead of writing it', async () => {
    resetStubModes()
    const vscodeUser = join(fakeHome, '.config', 'Code', 'User')
    mkdirSync(vscodeUser, { recursive: true })
    const userMcp = join(vscodeUser, 'mcp.json')
    const profileMcp = join(vscodeUser, 'profiles', 'dev-b', 'mcp.json')
    mkdirSync(join(vscodeUser, 'profiles', 'dev-b'), { recursive: true })
    writeFileSync(profileMcp, JSON.stringify({ servers: { 'robrain-control': { command: 'node' } } }))
    // What 2.7.0–2.8.1 left behind, next to a server of the user's own.
    writeFileSync(userMcp, JSON.stringify({
      servers: {
        'robrain-sensing': { command: 'node', args: ['/old/sensing.js'] },
        github:            { type: 'http', url: 'https://api.githubcopilot.com/mcp/' },
      },
    }))

    prompts.inject([new Error('unexpected prompt during cloud install')])
    const lines: string[] = []
    const originalLog = console.log
    console.log = (...args: unknown[]) => { lines.push(args.join(' ')) }
    try {
      await installCommand({ token: 'test-token', editor: 'copilot', repoRoot: fakeRepo, skipInitProject: true })
    } finally {
      console.log = originalLog
    }

    const cfg = JSON.parse(readFileSync(userMcp, 'utf8')) as { servers: Record<string, unknown> }
    assert.deepEqual(Object.keys(cfg.servers), ['github'])
    assert.match(lines.join('\n'), /npx robrain init-project/)
    assert.deepEqual(JSON.parse(readFileSync(profileMcp, 'utf8')), { servers: {} })
    assert.match(lines.join('\n'), /Removed RoBrain from VS Code's user-level .*User\/mcp\.json \(it would override/)
    assert.match(lines.join('\n'), /user-level .*profiles\/dev-b\/mcp\.json/)
    // The repo entries init-project writes read their keys through this preload.
    assert.ok(existsSync(join(fakeHome, '.robrain', 'mcp', 'robrain-env.mjs')))
    rmSync(join(fakeHome, '.config'), { recursive: true, force: true })
  })

  it('buildCloudMcpOptions is thin and keeps the provisioned provider for display only', () => {
    const opts = buildCloudMcpOptions(
      { ...provisioned, embeddingProvider: 'openai' },
      { includeControl: false },
    )
    assert.equal(opts.thin, true)
    assert.equal(opts.embeddingProvider, 'openai')
    assert.equal(opts.embeddingKey, '')
    assert.equal(opts.anthropicKey, '')
    assert.equal(opts.perceptionKey, provisioned.perceptionKey)
  })
})
