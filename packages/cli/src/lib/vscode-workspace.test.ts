import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { execFileSync } from 'child_process'
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  checkVSCodeUserConfigs,
  checkVSCodeWorkspace,
  claudeCodeEndpointMismatches,
  excludeRootMcpJsonFromGit,
  mergeRoBrainRootServers,
  removeRoBrainFromVSCodeUserConfig,
  removeRoBrainFromVSCodeUserConfigs,
  removeUnusedRoBrainEnvFile,
  roBrainWorkspaceEntry,
  rootMcpJsonHasRoBrain,
  vscodeConfigHasRoBrain,
  vscodeUserMcpPaths,
  wireVSCodeWorkspace,
  writeRootMcpJson,
  VSCODE_ENV_FILE_REF,
} from './vscode-workspace.js'
import { ENV_PRELOAD_SOURCE, ensureEnvPreload, envPreloadImportSpecifier } from './env-preload.js'
import {
  roBrainAckRuleMissesConflict,
  writeAgentsMd,
  writeClaudeMd,
  writeCopilotInstructions,
  writeCursorRoBrainRule,
  writeMcpConfig,
} from './editor.js'

function withTmp(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'robrain-vscode-ws-'))
  try { fn(dir) } finally { rmSync(dir, { recursive: true, force: true }) }
}

const readJson = (p: string) => JSON.parse(readFileSync(p, 'utf8')) as Record<string, any>
const mcpPath = (dir: string) => join(dir, '.vscode', 'mcp.json')
const rootPath = (dir: string) => join(dir, '.mcp.json')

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

describe('root .mcp.json', () => {
  it('writes stdio servers with only non-secret env, the preload, and no envFile', () => withTmp(dir => {
    const servers = serversIn(dir)
    const result = writeRootMcpJson(dir, servers)
    assert.equal(result.status, 'written')

    const raw = readFileSync(rootPath(dir), 'utf8')
    assert.ok(!raw.includes('secret') && !raw.includes('API_KEY') && !raw.includes('envFile'), 'no keys, no envFile')
    const cfg = JSON.parse(raw) as Record<string, any>
    assert.equal(cfg.servers, undefined)
    assert.deepEqual(cfg.mcpServers['robrain-sensing'], {
      type:    'stdio',
      command: 'node',
      args:    ['--import', envPreloadImportSpecifier(servers.envPreloadPath), servers.sensingMcpPath],
      env:     { ROBRAIN_MODE: 'cloud', ROBRAIN_PROJECT_ID: 'contoso-demo' },
    })
    assert.deepEqual(cfg.mcpServers['robrain-control'].env, { ROBRAIN_MODE: 'cloud', ROBRAIN_PROJECT_ID: 'contoso-demo' })
    assert.match(cfg.mcpServers['robrain-control'].args[1], /^file:\/\//)
    assert.ok(!raw.includes('${'), 'no editor variables')
  }))

  it('registers only robrain-sensing without Control, and drops a stale robrain-control', () => withTmp(dir => {
    writeRootMcpJson(dir, serversIn(dir))
    writeRootMcpJson(dir, serversIn(dir, { includeControl: false }))
    assert.deepEqual(Object.keys(readJson(rootPath(dir)).mcpServers), ['robrain-sensing'])
  }))

  it('keeps other servers and unknown keys', () => withTmp(dir => {
    writeFileSync(rootPath(dir), JSON.stringify({
      mcpServers: { github: { type: 'http', url: 'https://api.githubcopilot.com/mcp/' } },
      custom:     { keep: true },
    }))
    writeRootMcpJson(dir, serversIn(dir))
    const cfg = readJson(rootPath(dir))
    assert.equal(cfg.mcpServers.github.url, 'https://api.githubcopilot.com/mcp/')
    assert.deepEqual(cfg.custom, { keep: true })
    assert.ok(cfg.mcpServers['robrain-sensing'])
  }))

  it('drops RoBrain entries under "servers" and keeps the user\'s own there', () => withTmp(dir => {
    const servers = serversIn(dir)
    const merged = mergeRoBrainRootServers({
      servers: { 'robrain-sensing': { command: 'node', args: ['/old.js'] }, mine: { command: 'x' } },
    }, servers)
    assert.deepEqual(Object.keys(merged.servers as object), ['mine'])
    assert.ok((merged.mcpServers as Record<string, unknown>)['robrain-sensing'])

    const onlyOurs = mergeRoBrainRootServers({ servers: { 'robrain-control': {} } }, servers)
    assert.equal(onlyOurs.servers, undefined)
  }))

  it('refuses a file with comments and leaves it byte-for-byte untouched', () => withTmp(dir => {
    const jsonc = '{\n  // my servers\n  "mcpServers": {}\n}\n'
    writeFileSync(rootPath(dir), jsonc)
    assert.equal(writeRootMcpJson(dir, serversIn(dir)).status, 'refused')
    assert.equal(readFileSync(rootPath(dir), 'utf8'), jsonc)
  }))

  it('is idempotent: a second run reports unchanged and does not rewrite', () => withTmp(dir => {
    const servers = serversIn(dir)
    writeRootMcpJson(dir, servers)
    const first = readFileSync(rootPath(dir), 'utf8')
    assert.equal(writeRootMcpJson(dir, servers).status, 'unchanged')
    assert.equal(readFileSync(rootPath(dir), 'utf8'), first)
  }))

  it('updates the project id in place when init-project runs with a new one', () => withTmp(dir => {
    writeRootMcpJson(dir, serversIn(dir))
    writeRootMcpJson(dir, serversIn(dir, { projectId: 'other' }))
    assert.equal(readJson(rootPath(dir)).mcpServers['robrain-sensing'].env.ROBRAIN_PROJECT_ID, 'other')
  }))

  it('replaces a "Migrate" copy that had the keys inlined', () => withTmp(dir => {
    writeFileSync(rootPath(dir), JSON.stringify({ mcpServers: { 'robrain-sensing': { command: 'node', args: ['/x.js'], env: { PERCEPTION_API_KEY: 'pk-secret' } } } }))
    const result = writeRootMcpJson(dir, serversIn(dir, { includeControl: false }))
    assert.equal(result.status === 'written' && result.migrated, true)
    assert.ok(!readFileSync(rootPath(dir), 'utf8').includes('pk-secret'))
  }))
})

describe('migration from .vscode/mcp.json (2.8.2–2.8.3)', () => {
  it('moves envFile entries to .mcp.json, removes .env.robrain, keeps other servers, inputs and keys', () => withTmp(dir => {
    writeLegacyEnvFileWiring(dir, { github: { type: 'http', url: 'https://api.githubcopilot.com/mcp/' } })
    const wiring = wireVSCodeWorkspace(dir, serversIn(dir))
    assert.deepEqual(wiring.mcp, { status: 'written', path: rootPath(dir), migrated: false })
    assert.deepEqual(wiring.vscodeMcp, { status: 'removed', path: mcpPath(dir), deletedFile: false, names: ['robrain-sensing', 'robrain-control'] })
    assert.equal(wiring.envFile, 'removed')
    assert.equal(existsSync(join(dir, '.env.robrain')), false)

    const vscode = readJson(mcpPath(dir))
    assert.deepEqual(Object.keys(vscode.servers), ['github'])
    assert.equal(vscode.inputs[0].id, 'gh-token')
    assert.deepEqual(vscode.custom, { keep: true })
    const root = readFileSync(rootPath(dir), 'utf8')
    assert.ok(!root.includes('envFile') && !root.includes('secret'))
    assert.equal(JSON.parse(root).mcpServers['robrain-sensing'].env.ROBRAIN_PROJECT_ID, 'contoso-demo')
  }))

  it('deletes .vscode/mcp.json when RoBrain was all it held', () => withTmp(dir => {
    mkdirSync(join(dir, '.vscode'))
    writeFileSync(mcpPath(dir), JSON.stringify({ servers: { 'robrain-sensing': roBrainWorkspaceEntry('/x.js', { projectId: 'p' }) }, inputs: [] }))
    const wiring = wireVSCodeWorkspace(dir, serversIn(dir))
    assert.equal(wiring.vscodeMcp?.status === 'removed' && wiring.vscodeMcp.deletedFile, true)
    assert.equal(existsSync(mcpPath(dir)), false)
  }))

  it('is idempotent: the second run changes nothing', () => withTmp(dir => {
    writeLegacyEnvFileWiring(dir)
    wireVSCodeWorkspace(dir, serversIn(dir))
    const first = readFileSync(rootPath(dir), 'utf8')
    const again = wireVSCodeWorkspace(dir, serversIn(dir))
    assert.equal(again.mcp.status, 'unchanged')
    assert.equal(again.vscodeMcp?.status, 'none')
    assert.equal(again.envFile, 'absent')
    assert.equal(readFileSync(rootPath(dir), 'utf8'), first)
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

  it('touches nothing else when .mcp.json is refused', () => withTmp(dir => {
    writeLegacyEnvFileWiring(dir)
    writeFileSync(rootPath(dir), '{ /* x */ }')
    const before = readFileSync(mcpPath(dir), 'utf8')
    const wiring = wireVSCodeWorkspace(dir, serversIn(dir))
    assert.equal(wiring.mcp.status, 'refused')
    assert.equal(wiring.envFile, undefined)
    assert.equal(readFileSync(mcpPath(dir), 'utf8'), before)
    assert.ok(existsSync(join(dir, '.env.robrain')))
  }))
})

describe('Claude Code and the shared .mcp.json', () => {
  it('keeps an untracked .mcp.json out of git via .git/info/exclude, once, and leaves a tracked one alone', () => withTmp(dir => {
    const git = (...args: string[]) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' })
    assert.equal(excludeRootMcpJsonFromGit(dir), 'no-git')
    git('init', '-q')
    writeRootMcpJson(dir, serversIn(dir))
    assert.equal(excludeRootMcpJsonFromGit(dir), 'excluded')
    assert.match(readFileSync(join(dir, '.git', 'info', 'exclude'), 'utf8'), /^\/\.mcp\.json$/m)
    assert.equal(git('status', '--porcelain', '--', '.mcp.json'), '')
    assert.equal(excludeRootMcpJsonFromGit(dir), 'already')
    assert.equal(existsSync(join(dir, '.gitignore')), false)

    const tracked = join(dir, 'tracked')
    mkdirSync(tracked)
    execFileSync('git', ['-C', tracked, 'init', '-q'])
    writeFileSync(join(tracked, '.mcp.json'), '{}')
    execFileSync('git', ['-C', tracked, 'add', '.mcp.json'])
    assert.equal(excludeRootMcpJsonFromGit(tracked), 'tracked')
  }))

  it('anchors the exclude pattern at the repo top level for a project in a subfolder', () => withTmp(dir => {
    execFileSync('git', ['-C', dir, 'init', '-q'])
    const sub = join(dir, 'apps', 'web shop')
    mkdirSync(sub, { recursive: true })
    writeFileSync(join(dir, '.mcp.json'), '{}')
    writeRootMcpJson(sub, serversIn(sub))
    assert.equal(excludeRootMcpJsonFromGit(sub), 'excluded')
    const status = execFileSync('git', ['-C', dir, 'status', '--porcelain', '--untracked-files=all'], { encoding: 'utf8' })
    assert.doesNotMatch(status, /apps\/web shop\/\.mcp\.json/)
    // The top-level .mcp.json is not RoBrain's and stays visible.
    assert.match(status, /^\?\? \.mcp\.json$/m)
    assert.equal(excludeRootMcpJsonFromGit(sub), 'already')
  }))

  it('flags Claude Code user-level entries that launch differently from .mcp.json', () => withTmp(dir => {
    const servers = serversIn(dir)
    writeRootMcpJson(dir, servers)
    const claudeJson = join(dir, 'claude.json')
    const spec = envPreloadImportSpecifier(servers.envPreloadPath)
    writeFileSync(claudeJson, JSON.stringify({ theme: 'dark', mcpServers: {
      'robrain-sensing': { command: 'node', args: [servers.sensingMcpPath], env: { PERCEPTION_API_KEY: 'k' } },
      'robrain-control': { command: 'node', args: ['--import', spec, servers.controlMcpPath], env: {} },
    } }))
    assert.deepEqual(claudeCodeEndpointMismatches(claudeJson, dir), ['robrain-sensing'])
    assert.deepEqual(claudeCodeEndpointMismatches(join(dir, 'missing.json'), dir), [])
  }))

  it('install gives Claude Code the same launch as .mcp.json, and leaves other editors as they were', () => withTmp(dir => {
    const servers = serversIn(dir)
    writeRootMcpJson(dir, servers)
    const spec = envPreloadImportSpecifier(servers.envPreloadPath)
    const opts = {
      sensingMcpPath: servers.sensingMcpPath, controlMcpPath: servers.controlMcpPath,
      anthropicKey: '', perceptionUrl: 'https://p', perceptionKey: 'pk', planningUrl: 'https://c', planningKey: 'ck',
      embeddingProvider: 'voyage', embeddingKey: '', thin: true, envPreloadImport: spec,
    }
    const claudeJson = join(dir, 'claude.json')
    writeFileSync(claudeJson, JSON.stringify({ theme: 'dark' }))
    writeMcpConfig(claudeJson, opts, 'claude-code')
    assert.deepEqual(claudeCodeEndpointMismatches(claudeJson, dir), [])
    assert.equal(readJson(claudeJson).theme, 'dark')

    const cursorJson = join(dir, 'cursor.json')
    writeMcpConfig(cursorJson, opts, 'cursor')
    assert.deepEqual(readJson(cursorJson).mcpServers['robrain-sensing'].args, [servers.sensingMcpPath])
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

describe('rootMcpJsonHasRoBrain (doctor editor wiring)', () => {
  it('is true for a root .mcp.json written by init-project', () => withTmp(dir => {
    writeRootMcpJson(dir, serversIn(dir))
    assert.equal(rootMcpJsonHasRoBrain(dir), true)
  }))

  it('is false when the file is missing, has other servers only, or is not JSON', () => withTmp(dir => {
    assert.equal(rootMcpJsonHasRoBrain(dir), false)
    const p = join(dir, '.mcp.json')
    writeFileSync(p, JSON.stringify({ mcpServers: { github: { command: 'x' } } }))
    assert.equal(rootMcpJsonHasRoBrain(dir), false)
    writeFileSync(p, '{ // comment\n }')
    assert.equal(rootMcpJsonHasRoBrain(dir), false)
  }))

  it('ignores RoBrain under the VS Code-only "servers" key', () => withTmp(dir => {
    writeFileSync(join(dir, '.mcp.json'), JSON.stringify({ servers: { 'robrain-sensing': {} } }))
    assert.equal(rootMcpJsonHasRoBrain(dir), false)
  }))
})

describe('checkVSCodeWorkspace (doctor)', () => {
  it('returns null when neither .mcp.json nor .vscode/mcp.json has RoBrain', () => withTmp(dir => {
    assert.equal(checkVSCodeWorkspace(dir, null), null)
    writeFileSync(rootPath(dir), JSON.stringify({ mcpServers: { github: {} } }))
    assert.equal(checkVSCodeWorkspace(dir, null), null)
  }))

  it('passes for a fresh wiring', () => withTmp(dir => {
    wireVSCodeWorkspace(dir, serversIn(dir))
    const check = checkVSCodeWorkspace(dir, [join(dir, 'no-user-config.json')])
    assert.equal(check?.level, 'pass')
    assert.match(check!.detail, /^\.mcp\.json — robrain-sensing, robrain-control/)
  }))

  it('fails on RoBrain wired only in .vscode/mcp.json (envFile or not) and says to re-run init-project', () => withTmp(dir => {
    writeLegacyEnvFileWiring(dir)
    const check = checkVSCodeWorkspace(dir, null)
    assert.equal(check?.level, 'fail')
    assert.match(check!.detail, /Migration available/)
    assert.match(check!.hint!, /init-project/)
  }))

  it('fails on envFile or keys in .mcp.json', () => withTmp(dir => {
    writeFileSync(rootPath(dir), JSON.stringify({ mcpServers: { 'robrain-sensing': { command: 'node', envFile: VSCODE_ENV_FILE_REF } } }))
    assert.match(checkVSCodeWorkspace(dir, null)!.detail, /envFile/)
    writeFileSync(rootPath(dir), JSON.stringify({ mcpServers: { 'robrain-sensing': { command: 'node', env: { PERCEPTION_API_KEY: 'pk' } } } }))
    assert.match(checkVSCodeWorkspace(dir, null)!.detail, /PERCEPTION_API_KEY/)
  }))

  it('fails when the preload the entry loads is missing', () => withTmp(dir => {
    const servers = serversIn(dir)
    writeRootMcpJson(dir, servers)
    rmSync(servers.envPreloadPath)
    const check = checkVSCodeWorkspace(dir, null)
    assert.equal(check?.level, 'fail')
    assert.match(check!.detail, /robrain-env\.mjs, which is missing/)
  }))

  it('warns on a .vscode/mcp.json copy, a user-level copy in any profile, or a leftover .env.robrain', () => withTmp(dir => {
    wireVSCodeWorkspace(dir, serversIn(dir))
    mkdirSync(join(dir, '.vscode'), { recursive: true })
    writeFileSync(mcpPath(dir), JSON.stringify({ servers: { 'robrain-sensing': {} } }))
    assert.match(checkVSCodeWorkspace(dir, null)!.detail, /also in \.vscode\/mcp\.json/)
    rmSync(mcpPath(dir))

    const profileMcp = join(dir, 'profile-mcp.json')
    writeFileSync(profileMcp, JSON.stringify({ servers: { 'robrain-sensing': {} } }))
    const check = checkVSCodeWorkspace(dir, [join(dir, 'default-mcp.json'), profileMcp])
    assert.equal(check?.level, 'warn')
    assert.match(check!.detail, /user-level mcp\.json/)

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
