import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, chmodSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  buildVSCodeCloudEnv,
  checkVSCodeWorkspace,
  ensureGitIgnored,
  mergeRoBrainWorkspaceServers,
  removeRoBrainFromVSCodeUserConfig,
  vscodeConfigHasRoBrain,
  wireVSCodeWorkspace,
  writeRoBrainEnvFile,
  writeVSCodeWorkspaceMcp,
  VSCODE_ENV_FILE_REF,
} from './vscode-workspace.js'
import { roBrainAckRuleMissesConflict, writeAgentsMd, writeCopilotInstructions } from './editor.js'

const servers = {
  sensingMcpPath: '/home/dev/.robrain/mcp/sensing/dist/index.js',
  controlMcpPath: '/home/dev/.robrain/mcp/control/dist/index.js',
  includeControl: true,
}

const cloud = { perceptionUrl: 'https://api.example', perceptionKey: 'pk-secret', planningUrl: 'https://api.example', planningKey: 'pl-secret' }

function withTmp(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'robrain-vscode-ws-'))
  try { fn(dir) } finally { rmSync(dir, { recursive: true, force: true }) }
}

const readJson = (p: string) => JSON.parse(readFileSync(p, 'utf8')) as Record<string, any>
const mcpPath = (dir: string) => join(dir, '.vscode', 'mcp.json')

describe('.vscode/mcp.json', () => {
  it('writes stdio servers under "servers" with envFile and no keys', () => withTmp(dir => {
    const result = writeVSCodeWorkspaceMcp(dir, servers)
    assert.equal(result.status, 'written')

    const raw = readFileSync(mcpPath(dir), 'utf8')
    assert.ok(!raw.includes('secret'), 'no keys in mcp.json')
    const cfg = JSON.parse(raw) as Record<string, any>
    assert.equal(cfg.mcpServers, undefined)
    assert.deepEqual(cfg.servers['robrain-sensing'], {
      type: 'stdio', command: 'node', args: [servers.sensingMcpPath], envFile: VSCODE_ENV_FILE_REF,
    })
    assert.equal(cfg.servers['robrain-control'].envFile, '${workspaceFolder}/.env.robrain')
    assert.equal(cfg.servers['robrain-control'].env, undefined)
  }))

  it('registers only robrain-sensing without Control, and drops a stale robrain-control', () => withTmp(dir => {
    writeVSCodeWorkspaceMcp(dir, servers)
    writeVSCodeWorkspaceMcp(dir, { ...servers, includeControl: false })
    assert.deepEqual(Object.keys(readJson(mcpPath(dir)).servers), ['robrain-sensing'])
  }))

  it('keeps other servers, inputs and unknown keys', () => withTmp(dir => {
    mkdirSync(join(dir, '.vscode'))
    writeFileSync(mcpPath(dir), JSON.stringify({
      inputs:  [{ type: 'promptString', id: 'gh-token', password: true }],
      servers: { github: { type: 'http', url: 'https://api.githubcopilot.com/mcp/' } },
      sandbox: { enabled: true },
    }))
    writeVSCodeWorkspaceMcp(dir, servers)
    const cfg = readJson(mcpPath(dir))
    assert.equal(cfg.inputs[0].id, 'gh-token')
    assert.equal(cfg.servers.github.url, 'https://api.githubcopilot.com/mcp/')
    assert.deepEqual(cfg.sandbox, { enabled: true })
    assert.ok(cfg.servers['robrain-sensing'])
  }))

  it('moves RoBrain entries out of "mcpServers" and keeps the user\'s own there', () => {
    const merged = mergeRoBrainWorkspaceServers({
      mcpServers: { 'robrain-sensing': { command: 'node', args: ['/old.js'] }, mine: { command: 'x' } },
    }, servers)
    assert.deepEqual(Object.keys(merged.mcpServers as object), ['mine'])
    assert.ok((merged.servers as Record<string, unknown>)['robrain-sensing'])

    const onlyOurs = mergeRoBrainWorkspaceServers({ mcpServers: { 'robrain-control': {} } }, servers)
    assert.equal(onlyOurs.mcpServers, undefined)
  })

  it('refuses a file with comments and leaves it byte-for-byte untouched', () => withTmp(dir => {
    mkdirSync(join(dir, '.vscode'))
    const jsonc = '{\n  // my servers\n  "servers": {}\n}\n'
    writeFileSync(mcpPath(dir), jsonc)
    const result = writeVSCodeWorkspaceMcp(dir, servers)
    assert.equal(result.status, 'refused')
    assert.equal(readFileSync(mcpPath(dir), 'utf8'), jsonc)
  }))

  it('is idempotent: a second run reports unchanged and does not rewrite', () => withTmp(dir => {
    writeVSCodeWorkspaceMcp(dir, servers)
    const first = readFileSync(mcpPath(dir), 'utf8')
    assert.equal(writeVSCodeWorkspaceMcp(dir, servers).status, 'unchanged')
    assert.equal(readFileSync(mcpPath(dir), 'utf8'), first)
  }))
})

describe('.env.robrain', () => {
  it('holds the keys, mode 0600, and is idempotent', () => withTmp(dir => {
    const env = buildVSCodeCloudEnv(cloud, true)
    assert.equal(writeRoBrainEnvFile(dir, env), 'written')
    const p = join(dir, '.env.robrain')
    const text = readFileSync(p, 'utf8')
    assert.match(text, /^ROBRAIN_MODE=cloud$/m)
    assert.match(text, /^PERCEPTION_API_KEY=pk-secret$/m)
    assert.match(text, /^PLANNING_API_KEY=pl-secret$/m)
    if (process.platform !== 'win32') assert.equal(statSync(p).mode & 0o777, 0o600)

    chmodSync(p, 0o644)
    assert.equal(writeRoBrainEnvFile(dir, env), 'unchanged')
    if (process.platform !== 'win32') assert.equal(statSync(p).mode & 0o777, 0o600, 'mode re-applied')
  }))

  it('omits the Planning vars without Control', () => {
    assert.deepEqual(Object.keys(buildVSCodeCloudEnv(cloud, false)), ['ROBRAIN_MODE', 'PERCEPTION_API_URL', 'PERCEPTION_API_KEY'])
  })

  it('is added to .gitignore once', () => withTmp(dir => {
    writeFileSync(join(dir, '.gitignore'), 'node_modules')
    assert.equal(ensureGitIgnored(dir, '.env.robrain'), 'added')
    assert.equal(ensureGitIgnored(dir, '.env.robrain'), 'present')
    const lines = readFileSync(join(dir, '.gitignore'), 'utf8').split('\n')
    assert.equal(lines[0], 'node_modules')
    assert.equal(lines.filter(l => l === '.env.robrain').length, 1)
  }))
})

describe('wireVSCodeWorkspace', () => {
  it('writes nothing else when mcp.json is refused', () => withTmp(dir => {
    mkdirSync(join(dir, '.vscode'))
    writeFileSync(mcpPath(dir), '{ /* x */ }')
    const wiring = wireVSCodeWorkspace(dir, servers, buildVSCodeCloudEnv(cloud, true))
    assert.equal(wiring.mcp.status, 'refused')
    assert.equal(wiring.envFile, undefined)
    assert.throws(() => statSync(join(dir, '.env.robrain')))
  }))

  it('writes mcp.json, .env.robrain and .gitignore together', () => withTmp(dir => {
    const wiring = wireVSCodeWorkspace(dir, servers, buildVSCodeCloudEnv(cloud, true))
    assert.equal(wiring.mcp.status, 'written')
    assert.equal(wiring.envFile, 'written')
    assert.equal(wiring.gitignore, 'added')
    const again = wireVSCodeWorkspace(dir, servers, buildVSCodeCloudEnv(cloud, true))
    assert.deepEqual([again.mcp.status, again.envFile, again.gitignore], ['unchanged', 'unchanged', 'present'])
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
})

describe('checkVSCodeWorkspace (doctor)', () => {
  it('returns null without a .vscode/mcp.json', () => withTmp(dir => {
    assert.equal(checkVSCodeWorkspace(dir, null), null)
  }))

  it('passes for a fresh wiring', () => withTmp(dir => {
    wireVSCodeWorkspace(dir, servers, buildVSCodeCloudEnv(cloud, true))
    const check = checkVSCodeWorkspace(dir, join(dir, 'no-user-config.json'))
    assert.equal(check?.level, 'pass')
    assert.match(check!.detail, /robrain-sensing, robrain-control/)
  }))

  it('warns when the user-level file also has RoBrain (VS Code would use that one)', () => withTmp(dir => {
    wireVSCodeWorkspace(dir, servers, buildVSCodeCloudEnv(cloud, true))
    const user = join(dir, 'user-mcp.json')
    writeFileSync(user, JSON.stringify({ servers: { 'robrain-sensing': {} } }))
    const check = checkVSCodeWorkspace(dir, user)
    assert.equal(check?.level, 'warn')
    assert.match(check!.detail, /ignores this repo's/)
  }))

  it('fails when RoBrain sits under "mcpServers" or the keys file is missing', () => withTmp(dir => {
    mkdirSync(join(dir, '.vscode'))
    writeFileSync(mcpPath(dir), JSON.stringify({ mcpServers: { 'robrain-sensing': {} } }))
    assert.equal(checkVSCodeWorkspace(dir, null)?.level, 'fail')

    writeVSCodeWorkspaceMcp(dir, servers)
    const check = checkVSCodeWorkspace(dir, null)
    assert.equal(check?.level, 'fail')
    assert.match(check!.detail, /\.env\.robrain is missing/)
  }))
})

describe('Copilot instructions + acknowledgement rule', () => {
  it('writes .github/copilot-instructions.md with the project id and the CONFLICT rule, once', () => withTmp(dir => {
    mkdirSync(join(dir, '.github'))
    writeFileSync(join(dir, '.github', 'copilot-instructions.md'), '# Team rules\n\nUse pnpm.\n')
    writeCopilotInstructions(dir, 'demo-123')
    writeCopilotInstructions(dir, 'demo-123')
    const text = readFileSync(join(dir, '.github', 'copilot-instructions.md'), 'utf8')
    assert.ok(text.startsWith('# Team rules\n\nUse pnpm.\n'))
    assert.equal(text.split('<!-- robrain -->').length - 1, 1, 'one managed block')
    assert.match(text, /sensing_start_session\(project_id="demo-123"\)/)
    assert.match(text, /"⚠ ACKNOWLEDGEMENT\nREQUIRED" or "⚠ CONFLICT"/)
    assert.equal(roBrainAckRuleMissesConflict(text), false)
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
