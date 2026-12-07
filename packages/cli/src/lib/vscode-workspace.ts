// src/lib/vscode-workspace.ts
// ─────────────────────────────────────────────────────────────
// Per-repo VS Code (GitHub Copilot) wiring, written by `robrain init-project`
// on cloud installs:
//
//   <repo>/.vscode/mcp.json   robrain-sensing (+ robrain-control) as stdio
//                             servers under VS Code's `servers` key. Each
//                             entry carries only non-secret env
//                             (ROBRAIN_MODE, ROBRAIN_PROJECT_ID) and starts
//                             node with `--import ~/.robrain/mcp/robrain-env.mjs`,
//                             which fills the URLs and keys from
//                             ~/.robrain/config.json (see env-preload.ts).
//
// No `envFile`: Copilot's agent harness ignores it, so the servers started
// without their keys, and VS Code (1.149+) flagged each entry "Partially
// supported … Environment files are not supported by the Copilot harness".
// No keys in the file either: VS Code's own "Migrate" action copies a
// server's env into the repo's root .mcp.json, which nothing git-ignores.
//
// Why per repo and not VS Code's user-level mcp.json: the user-level file
// belongs to one VS Code profile (each profile reads its own
// User/profiles/<id>/mcp.json unless it shares MCP with Default), and it
// registers RoBrain in every workspace of that profile. When both files
// define a server with the same name, VS Code keeps the user-level one, so
// `robrain install` removes RoBrain from every profile's user-level file on
// cloud installs (see removeRoBrainFromVSCodeUserConfigs).
// ─────────────────────────────────────────────────────────────

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { dirname, join } from 'path'
import { fileURLToPath } from 'url'
import { isDeepStrictEqual } from 'util'
import { ENV_PRELOAD_PATH, envPreloadImportSpecifier } from './env-preload.js'

export const ROBRAIN_SERVER_NAMES = ['robrain-sensing', 'robrain-control'] as const

/** Keys file written by 2.8.2 builds before this fix; init-project removes it once unused. */
export const VSCODE_ENV_FILE = '.env.robrain'
/** How those builds pointed .vscode/mcp.json at it. */
export const VSCODE_ENV_FILE_REF = '${workspaceFolder}/.env.robrain'
/** First line RoBrain wrote into .env.robrain — a file without it is not ours to delete. */
const ENV_FILE_HEADER = '# RoBrain keys for this repo\'s VS Code MCP servers'

/** Env names that hold secrets; none of them belongs in a repo's MCP config. */
const SECRET_ENV_NAMES = ['PERCEPTION_API_KEY', 'PLANNING_API_KEY', 'RORYPLANS_API_KEY', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY']

export interface VSCodeWorkspaceServers {
  /** Absolute path to the Sensing MCP entry point (~/.robrain/mcp/sensing/dist/index.js). */
  sensingMcpPath: string
  /** Absolute path to the Control MCP entry point (~/.robrain/mcp/control/dist/index.js). */
  controlMcpPath: string
  /** Register robrain-control too (cloud installs with a Control bundle). */
  includeControl: boolean
  /** The repo's RoBrain project id (same as in CLAUDE.md / copilot-instructions.md). */
  projectId: string
  /** Preload that fills URLs and keys from ~/.robrain/config.json. Default: ~/.robrain/mcp/robrain-env.mjs. */
  envPreloadPath?: string
}

type JsonObject = Record<string, unknown>

function isPlainObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** The .vscode/mcp.json entry for one RoBrain server. Exported for doctor and tests. */
export function roBrainWorkspaceEntry(script: string, opts: Pick<VSCodeWorkspaceServers, 'projectId' | 'envPreloadPath'>): JsonObject {
  return {
    type:    'stdio',
    command: 'node',
    args:    ['--import', envPreloadImportSpecifier(opts.envPreloadPath ?? ENV_PRELOAD_PATH), script],
    env:     { ROBRAIN_MODE: 'cloud', ROBRAIN_PROJECT_ID: opts.projectId },
  }
}

/**
 * Pure merge: `existing` (a parsed .vscode/mcp.json) with RoBrain's servers
 * set under `servers`. Other servers, `inputs` and unknown keys stay. RoBrain
 * entries are replaced whole, which is also how an entry with `envFile` or
 * inline keys from an earlier release is migrated. RoBrain entries found
 * under `mcpServers` (a key VS Code ignores) are dropped, and the key with
 * them when nothing else is left in it.
 */
export function mergeRoBrainWorkspaceServers(existing: JsonObject, opts: VSCodeWorkspaceServers): JsonObject {
  const servers: JsonObject = { ...(isPlainObject(existing.servers) ? existing.servers : {}) }

  servers['robrain-sensing'] = roBrainWorkspaceEntry(opts.sensingMcpPath, opts)
  if (opts.includeControl) servers['robrain-control'] = roBrainWorkspaceEntry(opts.controlMcpPath, opts)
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
  /** `migrated`: the file had a RoBrain entry with envFile or inline keys, now replaced. */
  | { status: 'written' | 'unchanged'; path: string; migrated: boolean }
  /** File exists but is not plain JSON (comments, trailing commas) or has an odd shape; left untouched. */
  | { status: 'refused'; path: string; reason: string }

/** True when a server entry uses envFile or carries a secret in env. */
function entryNeedsMigration(entry: unknown): boolean {
  if (!isPlainObject(entry)) return false
  if (entry.envFile !== undefined) return true
  const env = isPlainObject(entry.env) ? entry.env : {}
  return SECRET_ENV_NAMES.some(k => k in env)
}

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

  const before = isPlainObject(existing.servers) ? existing.servers : {}
  const migrated = ROBRAIN_SERVER_NAMES.some(n => entryNeedsMigration(before[n]))

  const updated = mergeRoBrainWorkspaceServers(existing, opts)
  if (parsedExisting && isDeepStrictEqual(parsedExisting, updated)) {
    return { status: 'unchanged', path, migrated: false }
  }

  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(updated, null, 2) + '\n', 'utf8')
  return { status: 'written', path, migrated }
}

/** True when any server in a parsed mcp.json points envFile at .env.robrain. */
function referencesEnvFile(cfg: JsonObject): boolean {
  for (const key of ['servers', 'mcpServers'] as const) {
    const map = cfg[key]
    if (!isPlainObject(map)) continue
    for (const entry of Object.values(map)) {
      if (isPlainObject(entry) && typeof entry.envFile === 'string' && entry.envFile.includes(VSCODE_ENV_FILE)) return true
    }
  }
  return false
}

export type EnvFileCleanup =
  | 'removed'
  /** No .env.robrain in the repo. */
  | 'absent'
  /** Still referenced by a server in .vscode/mcp.json, or .vscode/mcp.json could not be read. */
  | 'in-use'
  /** The file was not written by RoBrain (no RoBrain header); left alone. */
  | 'not-ours'

/**
 * Deletes `<projectRoot>/.env.robrain` (written by 2.8.2 builds before this
 * fix) once no server in .vscode/mcp.json uses it and it still starts with
 * the header RoBrain wrote. Its .gitignore line stays: harmless, and it keeps
 * a stray copy out of git.
 */
export function removeUnusedRoBrainEnvFile(projectRoot: string): EnvFileCleanup {
  const envPath = join(projectRoot, VSCODE_ENV_FILE)
  if (!existsSync(envPath)) return 'absent'
  const mcp = join(projectRoot, '.vscode', 'mcp.json')
  if (existsSync(mcp)) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(mcp, 'utf8'))
      if (!isPlainObject(parsed) || referencesEnvFile(parsed)) return 'in-use'
    } catch {
      return 'in-use'
    }
  }
  if (!readFileSync(envPath, 'utf8').startsWith(ENV_FILE_HEADER)) return 'not-ours'
  rmSync(envPath)
  return 'removed'
}

export type RootMcpCleanup =
  | { status: 'removed'; path: string; deletedFile: boolean; names: string[] }
  | { status: 'none' | 'missing'; path: string }
  | { status: 'unparseable'; path: string }

/**
 * Removes robrain-* servers from the repo's root `.mcp.json`. RoBrain never
 * writes that file, but VS Code's "Migrate" action (Customizations →
 * Migrations) moves .vscode/mcp.json servers there with their env inlined —
 * keys included, in a file nothing git-ignores — and VS Code then lists each
 * RoBrain tool twice. Other servers and keys stay; the file is deleted only
 * when nothing but an empty server map is left.
 */
export function removeRoBrainFromRootMcpJson(projectRoot: string): RootMcpCleanup {
  const path = join(projectRoot, '.mcp.json')
  if (!existsSync(path)) return { status: 'missing', path }
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return { status: 'unparseable', path }
  }
  if (!isPlainObject(parsed)) return { status: 'unparseable', path }

  const names: string[] = []
  const updated: JsonObject = { ...parsed }
  for (const key of ['mcpServers', 'servers'] as const) {
    const map = parsed[key]
    if (!isPlainObject(map)) continue
    const next: JsonObject = { ...map }
    for (const name of ROBRAIN_SERVER_NAMES) {
      if (name in next) { delete next[name]; names.push(name) }
    }
    updated[key] = next
  }
  if (names.length === 0) return { status: 'none', path }

  const leftover = Object.entries(updated).filter(([k, v]) =>
    !((k === 'mcpServers' || k === 'servers') && isPlainObject(v) && Object.keys(v).length === 0))
  if (leftover.length === 0) {
    rmSync(path)
    return { status: 'removed', path, deletedFile: true, names }
  }
  writeFileSync(path, JSON.stringify(updated, null, 2) + '\n', 'utf8')
  return { status: 'removed', path, deletedFile: false, names }
}

export interface VSCodeWorkspaceWiring {
  mcp:      WorkspaceMcpResult
  /** Not attempted when mcp.json was refused. */
  envFile?: EnvFileCleanup
  /** Not attempted when mcp.json was refused. */
  rootMcp?: RootMcpCleanup
}

/** init-project's VS Code step: .vscode/mcp.json, then retire .env.robrain and root .mcp.json copies. */
export function wireVSCodeWorkspace(projectRoot: string, servers: VSCodeWorkspaceServers): VSCodeWorkspaceWiring {
  const mcp = writeVSCodeWorkspaceMcp(projectRoot, servers)
  if (mcp.status === 'refused') return { mcp }
  return {
    mcp,
    envFile: removeUnusedRoBrainEnvFile(projectRoot),
    rootMcp: removeRoBrainFromRootMcpJson(projectRoot),
  }
}

/**
 * Every user-level mcp.json VS Code may read, given the path of the Default
 * profile's (`<User>/mcp.json`): that one plus `<User>/profiles/<id>/mcp.json`
 * for each profile that has one.
 */
export function vscodeUserMcpPaths(defaultConfigPath: string): string[] {
  const paths = [defaultConfigPath]
  const profilesDir = join(dirname(defaultConfigPath), 'profiles')
  if (existsSync(profilesDir)) {
    for (const id of readdirSync(profilesDir).sort()) {
      const p = join(profilesDir, id, 'mcp.json')
      if (existsSync(p)) paths.push(p)
    }
  }
  return paths
}

export type UserConfigCleanup = 'removed' | 'none' | 'missing' | 'unparseable'

/**
 * Removes RoBrain's servers from one VS Code user-level mcp.json (under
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

/** The same cleanup across every VS Code profile's user-level mcp.json. */
export function removeRoBrainFromVSCodeUserConfigs(defaultConfigPath: string): Array<{ path: string; result: UserConfigCleanup }> {
  return vscodeUserMcpPaths(defaultConfigPath).map(path => ({ path, result: removeRoBrainFromVSCodeUserConfig(path) }))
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

/** The preload path an entry's args point at (`--import file:///…`), if any. */
function preloadPathOf(entry: JsonObject): string | null {
  const args = Array.isArray(entry.args) ? entry.args : []
  const i = args.indexOf('--import')
  const spec = i >= 0 ? args[i + 1] : undefined
  if (typeof spec !== 'string') return null
  try {
    return spec.startsWith('file:') ? fileURLToPath(spec) : spec
  } catch {
    return null
  }
}

/**
 * Doctor check for the repo's VS Code wiring. Returns null when the repo has
 * no .vscode/mcp.json — the caller decides whether that matters.
 * `userConfigPaths`: every VS Code user-level mcp.json (vscodeUserMcpPaths).
 */
export function checkVSCodeWorkspace(projectRoot: string, userConfigPaths: string[] | string | null): VSCodeWorkspaceCheck | null {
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

  const present = ROBRAIN_SERVER_NAMES.filter(n => isPlainObject(servers[n]))
  for (const name of present) {
    const entry = servers[name] as JsonObject
    if (entry.envFile !== undefined) {
      return {
        level:  'fail',
        detail: `${name} in .vscode/mcp.json uses "envFile", which GitHub Copilot ignores — the server starts without its keys and VS Code marks it "Partially supported"`,
        hint:   'Run: npx robrain init-project in this directory (migrates the entry and removes .env.robrain)',
      }
    }
    const env = isPlainObject(entry.env) ? entry.env : {}
    const secret = SECRET_ENV_NAMES.find(k => k in env)
    if (secret) {
      return {
        level:  'fail',
        detail: `${name} in .vscode/mcp.json holds ${secret} — keys do not belong in a repo file`,
        hint:   'Run: npx robrain init-project in this directory (moves the keys out; they are read from ~/.robrain/config.json)',
      }
    }
    const preload = preloadPathOf(entry)
    if (preload && !existsSync(preload)) {
      return {
        level:  'fail',
        detail: `${name} loads ${preload}, which is missing — the server starts without its keys`,
        hint:   'Run: npx robrain init-project in this directory (rewrites it)',
      }
    }
  }

  const rootMcp = join(projectRoot, '.mcp.json')
  if (existsSync(rootMcp)) {
    try {
      const root: unknown = JSON.parse(readFileSync(rootMcp, 'utf8'))
      const maps = isPlainObject(root) ? [root.mcpServers, root.servers].filter(isPlainObject) : []
      if (maps.some(m => ROBRAIN_SERVER_NAMES.some(n => n in m))) {
        return {
          level:  'warn',
          detail: 'RoBrain is also in this repo\'s root .mcp.json (VS Code\'s "Migrate" puts it there, keys included) — Copilot lists each RoBrain tool twice',
          hint:   'Run: npx robrain init-project in this directory (removes robrain-* from .mcp.json)',
        }
      }
    } catch {
      // Not ours to judge; VS Code reports its own parse errors.
    }
  }

  const userPaths = userConfigPaths === null ? [] : Array.isArray(userConfigPaths) ? userConfigPaths : [userConfigPaths]
  const shadowing = userPaths.filter(p => vscodeConfigHasRoBrain(p))
  if (shadowing.length > 0) {
    return {
      level:  'warn',
      detail: `RoBrain is also in VS Code's user-level mcp.json (${shadowing.join(', ')}) — VS Code uses that entry and ignores this repo's`,
      hint:   'Run: npx robrain install (removes it there), or delete robrain-* from those files',
    }
  }

  if (existsSync(join(projectRoot, VSCODE_ENV_FILE))) {
    return {
      level:  'warn',
      detail: `${VSCODE_ENV_FILE} is no longer used by RoBrain but still holds keys`,
      hint:   'Run: npx robrain init-project in this directory (removes it)',
    }
  }

  return { level: 'pass', detail: `.vscode/mcp.json — ${present.join(', ')} (keys from ~/.robrain/config.json)` }
}

/**
 * Doctor check for VS Code's user-level files: a RoBrain entry there that uses
 * envFile gets no keys under Copilot (and a workspace-variable envFile cannot
 * resolve at user level at all). Null when no user-level entry uses envFile.
 */
export function checkVSCodeUserConfigs(userConfigPaths: string[]): VSCodeWorkspaceCheck | null {
  for (const p of userConfigPaths) {
    if (!existsSync(p)) continue
    let parsed: unknown
    try { parsed = JSON.parse(readFileSync(p, 'utf8')) } catch { continue }
    const servers = isPlainObject(parsed) && isPlainObject(parsed.servers) ? parsed.servers : {}
    const name = ROBRAIN_SERVER_NAMES.find(n => isPlainObject(servers[n]) && (servers[n] as JsonObject).envFile !== undefined)
    if (name) {
      return {
        level:  'fail',
        detail: `${name} in ${p} uses "envFile", which GitHub Copilot ignores`,
        hint:   'Run: npx robrain install (removes it there), then npx robrain init-project in each repo',
      }
    }
  }
  return null
}
