import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { execFileSync } from 'child_process'
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  checkVSCodeUserConfigs,
  checkVSCodeWorkspace,
  mergeRoBrainWorkspaceServers,
  removeRoBrainFromRootMcpJson,
  removeRoBrainFromVSCodeUserConfig,
  removeRoBrainFromVSCodeUserConfigs,
  removeUnusedRoBrainEnvFile,
  roBrainWorkspaceEntry,
  vscodeConfigHasRoBrain,
  vscodeUserMcpPaths,
  wireVSCodeWorkspace,
  writeVSCodeWorkspaceMcp,
  VSCODE_ENV_FILE_REF,
} from './vscode-workspace.js'
import { ENV_PRELOAD_SOURCE, ensureEnvPreload, envPreloadImportSpecifier } from './env-preload.js'
import {
  roBrainAckRuleMissesConflict,
  writeAgentsMd,
  writeClaudeMd,
  writeCopilotInstructions,
  writeCursorRoBrainRule,
} from './editor.js'

function withTmp(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'robrain-vscode-ws-'))
  try { fn(dir) } finally { rmSync(dir, { recursive: true, force: true }) }
}

const readJson = (p: string) => JSON.parse(readFileSync(p, 'utf8')) as Record<string, any>
const mcpPath = (dir: string) => join(dir, '.vscode', 'mcp.json')

/** Server options with the preload inside the test's temp dir. */
function serversIn(dir: string, extra: Partial<{ includeControl: boolean; projectId: string }> = {}) {
  const envPreloadPath = join(dir, 'home', '.robrain', 'mcp', 'robrain-env.mjs')
  ensureEnvPreload(envPreloadPath)
  return {
    sensingMcpPath: '/home/dev/.robrain/mcp/sensing/dist/index.js',
    controlMcpPath: '/home/dev/.robrain/mcp/control/dist/index.js',
    includeControl: true,
    projectId:      'contoso-demo',
    envPreloadPath,
    ...extra,
  }
}

/** What 2.8.2 builds before this fix wrote: envFile entries plus a keys file. */
function writeLegacyEnvFileWiring(dir: string, extraServers: Record<string, unknown> = {}): void {
  mkdirSync(join(dir, '.vscode'), { recursive: true })
  const entry = (script: string) => ({ type: 'stdio', command: 'node', args: [script], envFile: VSCODE_ENV_FILE_REF })
  writeFileSync(mcpPath(dir), JSON.stringify({
    inputs:  [{ type: 'promptString', id: 'gh-token', password: true }],
    servers: {
      'robrain-sensing': entry('/home/dev/.robrain/mcp/sensing/dist/index.js'),
      'robrain-control': entry('/home/dev/.robrain/mcp/control/dist/index.js'),
      ...extraServers,
    },
    custom: { keep: true },
  }, null, 2))
  writeFileSync(join(dir, '.env.robrain'),
    '# RoBrain keys for this repo\'s VS Code MCP servers (.vscode/mcp.json envFile).\n' +
    '# Written by `robrain init-project`. Private: git-ignored, mode 0600.\n' +
    'ROBRAIN_MODE=cloud\nPERCEPTION_API_KEY=pk-secret\nPLANNING_API_KEY=pl-secret\n')
}

describe('.vscode/mcp.json', () => {
  it('writes stdio servers with only non-secret env, the preload, and no envFile', () => withTmp(dir => {
    const servers = serversIn(dir)
    const result = writeVSCodeWorkspaceMcp(dir, servers)
    assert.equal(result.status, 'written')

    const raw = readFileSync(mcpPath(dir), 'utf8')
    assert.ok(!raw.includes('secret') && !raw.includes('API_KEY') && !raw.includes('envFile'), 'no keys, no envFile')
    const cfg = JSON.parse(raw) as Record<string, any>
    assert.equal(cfg.mcpServers, undefined)
    assert.deepEqual(cfg.servers['robrain-sensing'], {
      type:    'stdio',
      command: 'node',
      args:    ['--import', envPreloadImportSpecifier(servers.envPreloadPath), servers.sensingMcpPath],
      env:     { ROBRAIN_MODE: 'cloud', ROBRAIN_PROJECT_ID: 'contoso-demo' },
    })
    assert.deepEqual(cfg.servers['robrain-control'].env, { ROBRAIN_MODE: 'cloud', ROBRAIN_PROJECT_ID: 'contoso-demo' })
    assert.match(cfg.servers['robrain-control'].args[1], /^file:\/\//)
    assert.ok(!raw.includes('${'), 'no VS Code variables (the Copilot harness cannot resolve every kind)')
  }))

  it('registers only robrain-sensing without Control, and drops a stale robrain-control', () => withTmp(dir => {
    writeVSCodeWorkspaceMcp(dir, serversIn(dir))
    writeVSCodeWorkspaceMcp(dir, serversIn(dir, { includeControl: false }))
    assert.deepEqual(Object.keys(readJson(mcpPath(dir)).servers), ['robrain-sensing'])
  }))

  it('keeps other servers, inputs and unknown keys', () => withTmp(dir => {
    mkdirSync(join(dir, '.vscode'))
    writeFileSync(mcpPath(dir), JSON.stringify({
      inputs:  [{ type: 'promptString', id: 'gh-token', password: true }],
      servers: { github: { type: 'http', url: 'https://api.githubcopilot.com/mcp/' } },
      sandbox: { enabled: true },
    }))
    writeVSCodeWorkspaceMcp(dir, serversIn(dir))
    const cfg = readJson(mcpPath(dir))
    assert.equal(cfg.inputs[0].id, 'gh-token')
    assert.equal(cfg.servers.github.url, 'https://api.githubcopilot.com/mcp/')
    assert.deepEqual(cfg.sandbox, { enabled: true })
    assert.ok(cfg.servers['robrain-sensing'])
  }))

  it('moves RoBrain entries out of "mcpServers" and keeps the user\'s own there', () => withTmp(dir => {
    const servers = serversIn(dir)
    const merged = mergeRoBrainWorkspaceServers({
      mcpServers: { 'robrain-sensing': { command: 'node', args: ['/old.js'] }, mine: { command: 'x' } },
    }, servers)
    assert.deepEqual(Object.keys(merged.mcpServers as object), ['mine'])
    assert.ok((merged.servers as Record<string, unknown>)['robrain-sensing'])

    const onlyOurs = mergeRoBrainWorkspaceServers({ mcpServers: { 'robrain-control': {} } }, servers)
    assert.equal(onlyOurs.mcpServers, undefined)
  }))

  it('refuses a file with comments and leaves it byte-for-byte untouched', () => withTmp(dir => {
    mkdirSync(join(dir, '.vscode'))
    const jsonc = '{\n  // my servers\n  "servers": {}\n}\n'
    writeFileSync(mcpPath(dir), jsonc)
    const result = writeVSCodeWorkspaceMcp(dir, serversIn(dir))
    assert.equal(result.status, 'refused')
    assert.equal(readFileSync(mcpPath(dir), 'utf8'), jsonc)
  }))

  it('is idempotent: a second run reports unchanged and does not rewrite', () => withTmp(dir => {
    const servers = serversIn(dir)
    writeVSCodeWorkspaceMcp(dir, servers)
    const first = readFileSync(mcpPath(dir), 'utf8')
    assert.equal(writeVSCodeWorkspaceMcp(dir, servers).status, 'unchanged')
    assert.equal(readFileSync(mcpPath(dir), 'utf8'), first)
  }))

  it('updates the project id in place when init-project runs with a new one', () => withTmp(dir => {
    writeVSCodeWorkspaceMcp(dir, serversIn(dir))
    writeVSCodeWorkspaceMcp(dir, serversIn(dir, { projectId: 'other' }))
    assert.equal(readJson(mcpPath(dir)).servers['robrain-sensing'].env.ROBRAIN_PROJECT_ID, 'other')
  }))
})

describe('migration from envFile wiring (2.8.2 builds before this fix)', () => {
  it('rewrites envFile entries to env, removes .env.robrain, keeps other servers, inputs and keys', () => withTmp(dir => {
    writeLegacyEnvFileWiring(dir, { github: { type: 'http', url: 'https://api.githubcopilot.com/mcp/' } })
    const wiring = wireVSCodeWorkspace(dir, serversIn(dir))
    assert.deepEqual(wiring.mcp, { status: 'written', path: mcpPath(dir), migrated: true })
    assert.equal(wiring.envFile, 'removed')
    assert.equal(existsSync(join(dir, '.env.robrain')), false)

    const raw = readFileSync(mcpPath(dir), 'utf8')
    assert.ok(!raw.includes('envFile') && !raw.includes('secret'))
    const cfg = JSON.parse(raw) as Record<string, any>
    assert.equal(cfg.servers.github.url, 'https://api.githubcopilot.com/mcp/')
    assert.equal(cfg.inputs[0].id, 'gh-token')
    assert.deepEqual(cfg.custom, { keep: true })
    assert.equal(cfg.servers['robrain-sensing'].env.ROBRAIN_PROJECT_ID, 'contoso-demo')
  }))

  it('also migrates an entry with keys inlined in env', () => withTmp(dir => {
    mkdirSync(join(dir, '.vscode'))
    writeFileSync(mcpPath(dir), JSON.stringify({ servers: { 'robrain-sensing': { command: 'node', args: ['/x.js'], env: { PERCEPTION_API_KEY: 'pk-secret' } } } }))
    const result = writeVSCodeWorkspaceMcp(dir, serversIn(dir, { includeControl: false }))
    assert.equal(result.status === 'written' && result.migrated, true)
    assert.ok(!readFileSync(mcpPath(dir), 'utf8').includes('pk-secret'))
  }))

  it('is idempotent: the second run changes nothing and reports no migration', () => withTmp(dir => {
    writeLegacyEnvFileWiring(dir)
    wireVSCodeWorkspace(dir, serversIn(dir))
    const first = readFileSync(mcpPath(dir), 'utf8')
    const again = wireVSCodeWorkspace(dir, serversIn(dir))
    assert.equal(again.mcp.status, 'unchanged')
    assert.equal(again.envFile, 'absent')
    assert.equal(again.rootMcp?.status, 'missing')
    assert.equal(readFileSync(mcpPath(dir), 'utf8'), first)
  }))

  it('keeps .env.robrain while another server still uses it, or when RoBrain did not write it', () => withTmp(dir => {
    writeLegacyEnvFileWiring(dir, { mine: { command: 'x', envFile: VSCODE_ENV_FILE_REF } })
    assert.equal(wireVSCodeWorkspace(dir, serversIn(dir)).envFile, 'in-use')
    assert.ok(existsSync(join(dir, '.env.robrain')))

    writeFileSync(mcpPath(dir), JSON.stringify({ servers: {} }))
    writeFileSync(join(dir, '.env.robrain'), 'MY_OWN=1\n')
    assert.equal(removeUnusedRoBrainEnvFile(dir), 'not-ours')
    assert.equal(readFileSync(join(dir, '.env.robrain'), 'utf8'), 'MY_OWN=1\n')
  }))

  it('touches nothing else when mcp.json is refused', () => withTmp(dir => {
    mkdirSync(join(dir, '.vscode'))
    writeFileSync(mcpPath(dir), '{ /* x */ }')
    writeFileSync(join(dir, '.env.robrain'), '# RoBrain keys for this repo\'s VS Code MCP servers\nK=v\n')
    const wiring = wireVSCodeWorkspace(dir, serversIn(dir))
    assert.equal(wiring.mcp.status, 'refused')
    assert.equal(wiring.envFile, undefined)
    assert.ok(existsSync(join(dir, '.env.robrain')))
  }))
})

describe('root .mcp.json (VS Code "Migrate" copies)', () => {
  it('removes robrain-* and deletes the file when nothing else is in it', () => withTmp(dir => {
    writeFileSync(join(dir, '.mcp.json'), JSON.stringify({ mcpServers: {
      'robrain-sensing': { command: 'node', env: { PERCEPTION_API_KEY: 'pk-secret' } },
      'robrain-control': { command: 'node', env: { PLANNING_API_KEY: 'pl-secret' } },
    } }))
    const result = removeRoBrainFromRootMcpJson(dir)
    assert.deepEqual(result, { status: 'removed', path: join(dir, '.mcp.json'), deletedFile: true, names: ['robrain-sensing', 'robrain-control'] })
    assert.equal(existsSync(join(dir, '.mcp.json')), false)
  }))

  it('keeps other servers and keys', () => withTmp(dir => {
    writeFileSync(join(dir, '.mcp.json'), JSON.stringify({ mcpServers: { 'robrain-sensing': {}, github: { url: 'u' } }, extra: 1 }))
    const result = removeRoBrainFromRootMcpJson(dir)
    assert.equal(result.status === 'removed' && result.deletedFile, false)
    assert.deepEqual(readJson(join(dir, '.mcp.json')), { mcpServers: { github: { url: 'u' } }, extra: 1 })
    assert.equal(removeRoBrainFromRootMcpJson(dir).status, 'none')
  }))

  it('leaves an unparseable file alone', () => withTmp(dir => {
    writeFileSync(join(dir, '.mcp.json'), '{ // x\n}')
    assert.equal(removeRoBrainFromRootMcpJson(dir).status, 'unparseable')
    assert.equal(readFileSync(join(dir, '.mcp.json'), 'utf8'), '{ // x\n}')
  }))
})

describe('env preload (~/.robrain/mcp/robrain-env.mjs)', () => {
  /** Runs node with the preload and prints the RoBrain env the server would see. */
  function envSeenByServer(dir: string, config: unknown, env: Record<string, string>): Record<string, string | undefined> {
    const preload = join(dir, 'robrain-env.mjs')
    ensureEnvPreload(preload)
    const configPath = join(dir, 'config.json')
    writeFileSync(configPath, JSON.stringify(config))
    const script = join(dir, 'server.mjs')
    writeFileSync(script, `const k = ['ROBRAIN_MODE','PERCEPTION_API_URL','PERCEPTION_API_KEY','PLANNING_API_URL','PLANNING_API_KEY','PLANNING_PROJECT_ID']
console.log(JSON.stringify(Object.fromEntries(k.map(n => [n, process.env[n]]))))`)
    const out = execFileSync(process.execPath, ['--import', envPreloadImportSpecifier(preload), script], {
      env: { PATH: process.env.PATH ?? '', ROBRAIN_CONFIG_PATH: configPath, ...env },
      encoding: 'utf8',
    })
    return JSON.parse(out) as Record<string, string | undefined>
  }

  const config = { thin: true, perceptionUrl: 'https://p.example', perceptionKey: 'pk', planningUrl: 'https://c.example', planningKey: 'ck' }

  it('fills URLs and keys from config.json and the project id for Control', () => withTmp(dir => {
    assert.deepEqual(envSeenByServer(dir, config, { ROBRAIN_PROJECT_ID: 'contoso-demo' }), {
      ROBRAIN_MODE: 'cloud', PERCEPTION_API_URL: 'https://p.example', PERCEPTION_API_KEY: 'pk',
      PLANNING_API_URL: 'https://c.example', PLANNING_API_KEY: 'ck', PLANNING_PROJECT_ID: 'contoso-demo',
    })
  }))

  it('never overrides what the environment already sets', () => withTmp(dir => {
    const seen = envSeenByServer(dir, config, { PERCEPTION_API_KEY: 'from-editor', PLANNING_PROJECT_ID: 'explicit', ROBRAIN_PROJECT_ID: 'x' })
    assert.equal(seen.PERCEPTION_API_KEY, 'from-editor')
    assert.equal(seen.PLANNING_PROJECT_ID, 'explicit')
    assert.equal(seen.PERCEPTION_API_URL, 'https://p.example')
  }))

  it('starts the server unchanged when config.json is missing', () => withTmp(dir => {
    const preload = join(dir, 'robrain-env.mjs')
    ensureEnvPreload(preload)
    const out = execFileSync(process.execPath, ['--import', envPreloadImportSpecifier(preload), '-e', 'console.log(process.env.PERCEPTION_API_KEY ?? "unset")'], {
      env: { PATH: process.env.PATH ?? '', ROBRAIN_CONFIG_PATH: join(dir, 'nope.json') }, encoding: 'utf8',
    })
    assert.equal(out.trim(), 'unset')
  }))

  it('is written once, holds no secrets', () => withTmp(dir => {
    const p = join(dir, 'm', 'robrain-env.mjs')
    assert.equal(ensureEnvPreload(p), 'written')
    assert.equal(ensureEnvPreload(p), 'unchanged')
    assert.equal(readFileSync(p, 'utf8'), ENV_PRELOAD_SOURCE)
  }))
})

describe('VS Code user-level mcp.json cleanup', () => {
  it('removes RoBrain from "servers" and legacy "mcpServers", keeps the rest', () => withTmp(dir => {
    const p = join(dir, 'mcp.json')
    writeFileSync(p, JSON.stringify({
      inputs: [{ id: 'x' }],
      servers: { 'robrain-sensing': {}, 'robrain-control': {}, github: { url: 'u' } },
      mcpServers: { 'robrain-sensing': {} },
    }))
    assert.equal(vscodeConfigHasRoBrain(p), true)
    assert.equal(removeRoBrainFromVSCodeUserConfig(p), 'removed')
    const cfg = readJson(p)
    assert.deepEqual(Object.keys(cfg.servers), ['github'])
    assert.equal(cfg.mcpServers, undefined)
    assert.equal(cfg.inputs[0].id, 'x')
    assert.equal(vscodeConfigHasRoBrain(p), false)
    assert.equal(removeRoBrainFromVSCodeUserConfig(p), 'none')
  }))

  it('leaves a file it cannot parse, and reports a missing one', () => withTmp(dir => {
    const p = join(dir, 'mcp.json')
    assert.equal(removeRoBrainFromVSCodeUserConfig(p), 'missing')
    writeFileSync(p, '{ // robrain-sensing\n}')
    assert.equal(removeRoBrainFromVSCodeUserConfig(p), 'unparseable')
    assert.equal(readFileSync(p, 'utf8'), '{ // robrain-sensing\n}')
  }))

  it('covers every VS Code profile, not only Default', () => withTmp(dir => {
    const user = join(dir, 'User')
    mkdirSync(join(user, 'profiles', 'a1'), { recursive: true })
    mkdirSync(join(user, 'profiles', 'b2'), { recursive: true })
    mkdirSync(join(user, 'profiles', 'c3'), { recursive: true }) // profile without its own mcp.json
    writeFileSync(join(user, 'mcp.json'), JSON.stringify({ servers: {} }))
    writeFileSync(join(user, 'profiles', 'a1', 'mcp.json'), JSON.stringify({ servers: { 'robrain-sensing': {} } }))
    writeFileSync(join(user, 'profiles', 'b2', 'mcp.json'), JSON.stringify({ servers: { other: {} } }))

    assert.deepEqual(vscodeUserMcpPaths(join(user, 'mcp.json')), [
      join(user, 'mcp.json'), join(user, 'profiles', 'a1', 'mcp.json'), join(user, 'profiles', 'b2', 'mcp.json'),
    ])
    assert.deepEqual(removeRoBrainFromVSCodeUserConfigs(join(user, 'mcp.json')).map(r => r.result), ['none', 'removed', 'none'])
    assert.equal(vscodeConfigHasRoBrain(join(user, 'profiles', 'a1', 'mcp.json')), false)
  }))
})

describe('checkVSCodeWorkspace (doctor)', () => {
  it('returns null without a .vscode/mcp.json', () => withTmp(dir => {
    assert.equal(checkVSCodeWorkspace(dir, null), null)
  }))

  it('passes for a fresh wiring', () => withTmp(dir => {
    wireVSCodeWorkspace(dir, serversIn(dir))
    const check = checkVSCodeWorkspace(dir, [join(dir, 'no-user-config.json')])
    assert.equal(check?.level, 'pass')
    assert.match(check!.detail, /robrain-sensing, robrain-control/)
  }))

  it('fails on a RoBrain entry that uses envFile and says to re-run init-project', () => withTmp(dir => {
    writeLegacyEnvFileWiring(dir)
    const check = checkVSCodeWorkspace(dir, null)
    assert.equal(check?.level, 'fail')
    assert.match(check!.detail, /envFile/)
    assert.match(check!.hint!, /init-project/)
  }))

  it('fails on keys inlined in .vscode/mcp.json', () => withTmp(dir => {
    mkdirSync(join(dir, '.vscode'))
    writeFileSync(mcpPath(dir), JSON.stringify({ servers: { 'robrain-sensing': { command: 'node', env: { PERCEPTION_API_KEY: 'pk' } } } }))
    assert.match(checkVSCodeWorkspace(dir, null)!.detail, /PERCEPTION_API_KEY/)
  }))

  it('fails when the preload the entry loads is missing', () => withTmp(dir => {
    const servers = serversIn(dir)
    writeVSCodeWorkspaceMcp(dir, servers)
    rmSync(servers.envPreloadPath)
    const check = checkVSCodeWorkspace(dir, null)
    assert.equal(check?.level, 'fail')
    assert.match(check!.detail, /robrain-env\.mjs, which is missing/)
  }))

  it('warns on a root .mcp.json copy, a user-level copy in any profile, or a leftover .env.robrain', () => withTmp(dir => {
    wireVSCodeWorkspace(dir, serversIn(dir))
    writeFileSync(join(dir, '.mcp.json'), JSON.stringify({ mcpServers: { 'robrain-sensing': {} } }))
    assert.match(checkVSCodeWorkspace(dir, null)!.detail, /root \.mcp\.json/)
    rmSync(join(dir, '.mcp.json'))

    const profileMcp = join(dir, 'profile-mcp.json')
    writeFileSync(profileMcp, JSON.stringify({ servers: { 'robrain-sensing': {} } }))
    const check = checkVSCodeWorkspace(dir, [join(dir, 'default-mcp.json'), profileMcp])
    assert.equal(check?.level, 'warn')
    assert.match(check!.detail, /ignores this repo's/)

    writeFileSync(join(dir, '.env.robrain'), 'K=v\n')
    assert.match(checkVSCodeWorkspace(dir, null)!.detail, /\.env\.robrain is no longer used/)
  }))

  it('fails on a user-level RoBrain entry that uses envFile', () => withTmp(dir => {
    const p = join(dir, 'mcp.json')
    writeFileSync(p, JSON.stringify({ servers: { 'robrain-sensing': { command: 'node', envFile: VSCODE_ENV_FILE_REF } } }))
    assert.equal(checkVSCodeUserConfigs([join(dir, 'missing.json'), p])?.level, 'fail')
    writeFileSync(p, JSON.stringify({ servers: { 'robrain-sensing': roBrainWorkspaceEntry('/x.js', { projectId: 'p' }) } }))
    assert.equal(checkVSCodeUserConfigs([p]), null)
  }))
})

describe('instruction blocks: acknowledgement rule', () => {
  const ackRule = /"⚠ ACKNOWLEDGEMENT\nREQUIRED" or "⚠ CONFLICT"/

  it('writes .github/copilot-instructions.md with the project id and the CONFLICT rule, once', () => withTmp(dir => {
    mkdirSync(join(dir, '.github'))
    writeFileSync(join(dir, '.github', 'copilot-instructions.md'), '# Team rules\n\nUse pnpm.\n')
    writeCopilotInstructions(dir, 'demo-123')
    writeCopilotInstructions(dir, 'demo-123')
    const text = readFileSync(join(dir, '.github', 'copilot-instructions.md'), 'utf8')
    assert.ok(text.startsWith('# Team rules\n\nUse pnpm.\n'))
    assert.equal(text.split('<!-- robrain -->').length - 1, 1, 'one managed block')
    assert.match(text, /sensing_start_session\(project_id="demo-123"\)/)
    assert.match(text, ackRule)
    assert.equal(roBrainAckRuleMissesConflict(text), false)
  }))

  it('CLAUDE.md, AGENTS.md and the Cursor rule carry the same CONFLICT rule', () => withTmp(dir => {
    writeClaudeMd(dir, 'demo-123', 'sensing+control')
    writeAgentsMd(dir, 'demo-123', 'sensing+control')
    writeCursorRoBrainRule(dir, 'demo-123', 'sensing+control')
    for (const f of ['CLAUDE.md', 'AGENTS.md', join('.cursor', 'rules', 'robrain.mdc')]) {
      const text = readFileSync(join(dir, f), 'utf8')
      assert.match(text, ackRule, f)
      assert.equal(roBrainAckRuleMissesConflict(text), false, f)
    }
  }))

  it('creates .github/ when the repo has none', () => withTmp(dir => {
    writeCopilotInstructions(dir, 'demo-123')
    assert.match(readFileSync(join(dir, '.github', 'copilot-instructions.md'), 'utf8'), /<!-- \/robrain -->/)
  }))

  it('flags a block written before the CONFLICT rule, but not a sensing-only block', () => withTmp(dir => {
    const old = '<!-- robrain -->\n### Acknowledgement rule\nWhen a result leads with "⚠ ACKNOWLEDGEMENT\nREQUIRED", stop.\n<!-- /robrain -->\n'
    assert.equal(roBrainAckRuleMissesConflict(old), true)
    writeAgentsMd(dir, 'p', 'sensing-only')
    assert.equal(roBrainAckRuleMissesConflict(readFileSync(join(dir, 'AGENTS.md'), 'utf8')), false)
    assert.equal(roBrainAckRuleMissesConflict('no block here'), false)
  }))
})
