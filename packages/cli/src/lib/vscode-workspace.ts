// src/lib/vscode-workspace.ts
// ─────────────────────────────────────────────────────────────
// Per-repo VS Code (GitHub Copilot) wiring, written by `robrain init-project`
// on cloud installs:
//
//   <repo>/.vscode/mcp.json   robrain-sensing (+ robrain-control) as stdio
//                             servers under VS Code's `servers` key, with
//                             `envFile` pointing at .env.robrain and no keys
//   <repo>/.env.robrain       the keys, mode 0600, added to .gitignore
//
// Why per repo and not VS Code's user-level mcp.json: the user-level file
// belongs to one VS Code profile (another profile reads its own mcp.json
// unless it was created sharing MCP with Default), and it registers RoBrain
// in every workspace of that profile. When both files define a server with
// the same name, VS Code (1.149) keeps the user-level one and ignores the
// repo's ("Overwriting mcp server … with …/User/mcp.json" in its log), so
// `robrain install` removes RoBrain from the user-level file on cloud
// installs (see removeRoBrainFromVSCodeUserConfig).
// ─────────────────────────────────────────────────────────────

import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'fs'
import { dirname, join } from 'path'
import { isDeepStrictEqual } from 'util'

export const ROBRAIN_SERVER_NAMES = ['robrain-sensing', 'robrain-control'] as const

/** File that holds the RoBrain keys for the repo's VS Code MCP servers. */
export const VSCODE_ENV_FILE = '.env.robrain'
/** How .vscode/mcp.json points at it — VS Code resolves ${workspaceFolder}. */
export const VSCODE_ENV_FILE_REF = '${workspaceFolder}/.env.robrain'

export interface VSCodeWorkspaceServers {
  /** Absolute path to the Sensing MCP entry point (~/.robrain/mcp/sensing/dist/index.js). */
  sensingMcpPath: string
  /** Absolute path to the Control MCP entry point (~/.robrain/mcp/control/dist/index.js). */
  controlMcpPath: string
  /** Register robrain-control too (cloud installs with a Control bundle). */
  includeControl: boolean
}

type JsonObject = Record<string, unknown>

function isPlainObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Pure merge: `existing` (a parsed .vscode/mcp.json) with RoBrain's servers
 * set under `servers`. Other servers, `inputs` and unknown keys stay. RoBrain
 * entries found under `mcpServers` (a key VS Code ignores) are dropped, and
 * the key with them when nothing else is left in it.
 */
export function mergeRoBrainWorkspaceServers(existing: JsonObject, opts: VSCodeWorkspaceServers): JsonObject {
  const servers: JsonObject = { ...(isPlainObject(existing.servers) ? existing.servers : {}) }
  const entry = (script: string): JsonObject => ({
    type:    'stdio',
    command: 'node',
    args:    [script],
    envFile: VSCODE_ENV_FILE_REF,
  })

  servers['robrain-sensing'] = entry(opts.sensingMcpPath)
  if (opts.includeControl) servers['robrain-control'] = entry(opts.controlMcpPath)
  else delete servers['robrain-control']

  const updated: JsonObject = { ...existing, servers }

  if (isPlainObject(existing.mcpServers)) {
    const legacy: JsonObject = { ...existing.mcpServers }
    for (const name of ROBRAIN_SERVER_NAMES) delete legacy[name]
    if (Object.keys(legacy).length > 0) updated.mcpServers = legacy
    else delete updated.mcpServers
  }

  return updated
}

export type WorkspaceMcpResult =
  | { status: 'written' | 'unchanged'; path: string }
  /** File exists but is not plain JSON (comments, trailing commas) or has an odd shape; left untouched. */
  | { status: 'refused'; path: string; reason: string }

/**
 * Writes or merges `<projectRoot>/.vscode/mcp.json`. VS Code allows comments
 * in that file; JSON.parse does not, and rewriting would drop them, so a file
 * that isn't plain JSON is refused rather than rewritten.
 */
export function writeVSCodeWorkspaceMcp(projectRoot: string, opts: VSCodeWorkspaceServers): WorkspaceMcpResult {
  const path = join(projectRoot, '.vscode', 'mcp.json')

  let existing: JsonObject = {}
  let parsedExisting: JsonObject | null = null
  if (existsSync(path)) {
    const raw = readFileSync(path, 'utf8')
    if (raw.trim() !== '') {
      let parsed: unknown
      try {
        parsed = JSON.parse(raw)
      } catch {
        return { status: 'refused', path, reason: 'not plain JSON (comments or trailing commas?) — rewriting it would drop them' }
      }
      if (!isPlainObject(parsed)) {
        return { status: 'refused', path, reason: 'top level is not a JSON object' }
      }
      if (parsed.servers !== undefined && !isPlainObject(parsed.servers)) {
        return { status: 'refused', path, reason: '"servers" is not an object' }
      }
      existing = parsed
      parsedExisting = parsed
    }
  }

  const updated = mergeRoBrainWorkspaceServers(existing, opts)
  if (parsedExisting && isDeepStrictEqual(parsedExisting, updated)) {
    return { status: 'unchanged', path }
  }

  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(updated, null, 2) + '\n', 'utf8')
  return { status: 'written', path }
}

function envLine(key: string, value: string): string {
  // Bare values for URLs and keys; double-quote anything a dotenv parser could misread.
  return /^[A-Za-z0-9_./:@+=,-]*$/.test(value) ? `${key}=${value}` : `${key}=${JSON.stringify(value)}`
}

/**
 * Writes `<projectRoot>/.env.robrain` (mode 0600) with the env the RoBrain
 * servers need. Rewrites only when the content changes; always re-applies
 * the mode.
 */
export function writeRoBrainEnvFile(projectRoot: string, env: Record<string, string>): 'written' | 'unchanged' {
  const path = join(projectRoot, VSCODE_ENV_FILE)
  const body =
    '# RoBrain keys for this repo\'s VS Code MCP servers (.vscode/mcp.json envFile).\n' +
    '# Written by `robrain init-project`. Private: git-ignored, mode 0600.\n' +
    Object.entries(env).map(([k, v]) => envLine(k, v)).join('\n') + '\n'

  const current = existsSync(path) ? readFileSync(path, 'utf8') : null
  if (current !== body) writeFileSync(path, body, { encoding: 'utf8', mode: 0o600 })
  chmodSync(path, 0o600)
  return current === body ? 'unchanged' : 'written'
}

/** Appends `name` to `<projectRoot>/.gitignore` unless a line already names it. */
export function ensureGitIgnored(projectRoot: string, name: string): 'added' | 'present' {
  const path = join(projectRoot, '.gitignore')
  const text = existsSync(path) ? readFileSync(path, 'utf8') : ''
  const lines = text.split(/\r?\n/).map(l => l.trim())
  if (lines.includes(name) || lines.includes(`/${name}`)) return 'present'
  const sep = text === '' || text.endsWith('\n') ? '' : '\n'
  writeFileSync(path, `${text}${sep}# RoBrain MCP keys for VS Code (robrain init-project)\n${name}\n`, 'utf8')
  return 'added'
}

/** Env for both RoBrain servers on a cloud install — one envFile serves both. */
export function buildVSCodeCloudEnv(config: {
  perceptionUrl: string
  perceptionKey: string
  planningUrl?:  string
  planningKey?:  string
}, includeControl: boolean): Record<string, string> {
  const env: Record<string, string> = {
    ROBRAIN_MODE:       'cloud',
    PERCEPTION_API_URL: config.perceptionUrl,
    PERCEPTION_API_KEY: config.perceptionKey,
  }
  if (includeControl) {
    env.PLANNING_API_URL = config.planningUrl ?? ''
    env.PLANNING_API_KEY = config.planningKey ?? ''
  }
  return env
}

export interface VSCodeWorkspaceWiring {
  mcp:       WorkspaceMcpResult
  /** Not written when mcp.json was refused. */
  envFile?:  'written' | 'unchanged'
  gitignore?: 'added' | 'present'
}

/** init-project's VS Code step: .vscode/mcp.json, then .env.robrain + .gitignore. */
export function wireVSCodeWorkspace(
  projectRoot: string,
  servers: VSCodeWorkspaceServers,
  env: Record<string, string>,
): VSCodeWorkspaceWiring {
  const mcp = writeVSCodeWorkspaceMcp(projectRoot, servers)
  if (mcp.status === 'refused') return { mcp }
  return {
    mcp,
    envFile:   writeRoBrainEnvFile(projectRoot, env),
    gitignore: ensureGitIgnored(projectRoot, VSCODE_ENV_FILE),
  }
}

export type UserConfigCleanup = 'removed' | 'none' | 'missing' | 'unparseable'

/**
 * Removes RoBrain's servers from VS Code's user-level mcp.json (under
 * `servers`, and under `mcpServers` where releases before 2.7.0 put them).
 * Everything else stays; a file that isn't plain JSON is left untouched.
 */
export function removeRoBrainFromVSCodeUserConfig(configPath: string): UserConfigCleanup {
  if (!existsSync(configPath)) return 'missing'
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(configPath, 'utf8'))
  } catch {
    return 'unparseable'
  }
  if (!isPlainObject(parsed)) return 'unparseable'

  let removed = false
  const updated: JsonObject = { ...parsed }
  for (const key of ['servers', 'mcpServers'] as const) {
    const map = parsed[key]
    if (!isPlainObject(map)) continue
    const next: JsonObject = { ...map }
    for (const name of ROBRAIN_SERVER_NAMES) {
      if (name in next) { delete next[name]; removed = true }
    }
    if (key === 'mcpServers' && Object.keys(next).length === 0) delete updated.mcpServers
    else updated[key] = next
  }
  if (!removed) return 'none'
  writeFileSync(configPath, JSON.stringify(updated, null, 2), 'utf8')
  return 'removed'
}

/** True when a VS Code mcp.json defines a RoBrain server under `servers`. */
export function vscodeConfigHasRoBrain(configPath: string | null): boolean {
  if (!configPath || !existsSync(configPath)) return false
  try {
    const parsed: unknown = JSON.parse(readFileSync(configPath, 'utf8'))
    return isPlainObject(parsed) && isPlainObject(parsed.servers)
      && ROBRAIN_SERVER_NAMES.some(n => n in (parsed.servers as JsonObject))
  } catch {
    return false
  }
}

export interface VSCodeWorkspaceCheck {
  level:   'pass' | 'warn' | 'fail'
  detail:  string
  hint?:   string
}

/**
 * Doctor check for the repo's VS Code wiring. Returns null when the repo has
 * no .vscode/mcp.json — the caller decides whether that matters.
 */
export function checkVSCodeWorkspace(projectRoot: string, userConfigPath: string | null): VSCodeWorkspaceCheck | null {
  const path = join(projectRoot, '.vscode', 'mcp.json')
  if (!existsSync(path)) return null

  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return {
      level:  'warn',
      detail: '.vscode/mcp.json is not plain JSON (comments?) — could not check it',
      hint:   'Make sure it has robrain-sensing under "servers"',
    }
  }
  const cfg = isPlainObject(parsed) ? parsed : {}
  const servers = isPlainObject(cfg.servers) ? cfg.servers : {}
  const legacy  = isPlainObject(cfg.mcpServers) ? cfg.mcpServers : {}

  const sensing = servers['robrain-sensing']
  if (!isPlainObject(sensing)) {
    if ('robrain-sensing' in legacy) {
      return {
        level:  'fail',
        detail: '.vscode/mcp.json has RoBrain under "mcpServers", which VS Code ignores',
        hint:   'Run: npx robrain init-project (moves it under "servers")',
      }
    }
    return {
      level:  'warn',
      detail: '.vscode/mcp.json has no robrain-sensing server',
      hint:   'Run: npx robrain init-project in this directory',
    }
  }

  if (sensing.envFile === VSCODE_ENV_FILE_REF) {
    const envPath = join(projectRoot, VSCODE_ENV_FILE)
    if (!existsSync(envPath)) {
      return {
        level:  'fail',
        detail: `${VSCODE_ENV_FILE} is missing — the RoBrain servers start without their keys`,
        hint:   'Run: npx robrain init-project in this directory',
      }
    }
    if (process.platform !== 'win32' && (statSync(envPath).mode & 0o077) !== 0) {
      return {
        level:  'warn',
        detail: `${VSCODE_ENV_FILE} is readable by other users`,
        hint:   `Run: chmod 600 ${VSCODE_ENV_FILE}`,
      }
    }
  }

  if (vscodeConfigHasRoBrain(userConfigPath)) {
    return {
      level:  'warn',
      detail: `RoBrain is also in VS Code's user-level mcp.json — VS Code uses that entry and ignores this repo's`,
      hint:   `Run: npx robrain install (removes it there), or delete robrain-* from ${userConfigPath}`,
    }
  }

  const names = ROBRAIN_SERVER_NAMES.filter(n => n in servers)
  return { level: 'pass', detail: `.vscode/mcp.json — ${names.join(', ')}` }
}
