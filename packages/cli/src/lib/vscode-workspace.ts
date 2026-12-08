// src/lib/vscode-workspace.ts
// ─────────────────────────────────────────────────────────────
// Per-repo VS Code (GitHub Copilot) wiring, written by `robrain init-project`
// on cloud installs:
//
//   <repo>/.mcp.json          robrain-sensing (+ robrain-control) as stdio
//                             servers under `mcpServers`. Each entry carries
//                             only non-secret env (ROBRAIN_MODE,
//                             ROBRAIN_PROJECT_ID) and starts node with
//                             `--import ~/.robrain/mcp/robrain-env.mjs`, which
//                             fills the URLs and keys from
//                             ~/.robrain/config.json (see env-preload.ts).
//
// Why the root .mcp.json and not .vscode/mcp.json: VS Code 1.149+ treats the
// root .mcp.json as native to Copilot's agent runtime, and marks every
// .vscode/mcp.json server "Migration available" (it offers to move it to
// .mcp.json). Releases 2.8.2–2.8.3 wrote .vscode/mcp.json; init-project now
// moves RoBrain out of it, or Copilot would list each tool twice.
//
// No `envFile`: Copilot's agent runtime ignores it, so the servers started
// without their keys, and VS Code flagged each entry "Partially supported".
// No keys either: .mcp.json is a file teams commit.
//
// Claude Code reads the root .mcp.json too. `robrain install` gives Claude
// Code's user-level RoBrain entries the same command and args, so Claude Code
// sees one endpoint and reports no conflict between the two scopes. Claude
// Code asks once before using a repo's .mcp.json servers; RoBrain leaves that
// consent to the user (approval is by server name, so pre-approving would also
// approve whatever a later commit puts under that name).
//
// The entries hold this machine's paths, so an untracked .mcp.json is added
// to .git/info/exclude (see excludeRootMcpJsonFromGit).
//
// Why per repo and not VS Code's user-level mcp.json: the user-level file
// belongs to one VS Code profile (each profile reads its own
// User/profiles/<id>/mcp.json unless it shares MCP with Default), and it
// registers RoBrain in every workspace of that profile. When both define a
// server with the same name, VS Code keeps the user-level one, so
// `robrain install` removes RoBrain from every profile's user-level file on
// cloud installs (see removeRoBrainFromVSCodeUserConfigs).
// ─────────────────────────────────────────────────────────────

import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs'
import { execFileSync } from 'child_process'
import { homedir } from 'os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'path'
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

/** The .mcp.json entry for one RoBrain server. Exported for doctor and tests. */
export function roBrainWorkspaceEntry(script: string, opts: Pick<VSCodeWorkspaceServers, 'projectId' | 'envPreloadPath'>): JsonObject {
  return {
    type:    'stdio',
    command: 'node',
    args:    ['--import', envPreloadImportSpecifier(opts.envPreloadPath ?? ENV_PRELOAD_PATH), script],
    env:     { ROBRAIN_MODE: 'cloud', ROBRAIN_PROJECT_ID: opts.projectId },
  }
}

/** Server-map keys a RoBrain entry may sit under: `mcpServers` (.mcp.json), `servers` (VS Code's format). */
const SERVER_MAP_KEYS = ['mcpServers', 'servers'] as const

/**
 * Pure merge: `existing` (a parsed root .mcp.json) with RoBrain's servers set
 * under `mcpServers`. Other servers and unknown keys stay. RoBrain entries are
 * replaced whole, which is also how an entry with `envFile` or inline keys
 * (a copy VS Code's "Migrate" made) is migrated. RoBrain entries under a
 * `servers` key (VS Code's format, not read from .mcp.json) are dropped, and
 * the key with them when nothing else is left in it.
 */
export function mergeRoBrainRootServers(existing: JsonObject, opts: VSCodeWorkspaceServers): JsonObject {
  const mcpServers: JsonObject = { ...(isPlainObject(existing.mcpServers) ? existing.mcpServers : {}) }

  mcpServers['robrain-sensing'] = roBrainWorkspaceEntry(opts.sensingMcpPath, opts)
  if (opts.includeControl) mcpServers['robrain-control'] = roBrainWorkspaceEntry(opts.controlMcpPath, opts)
  else delete mcpServers['robrain-control']

  const updated: JsonObject = { ...existing, mcpServers }

  if (isPlainObject(existing.servers)) {
    const other: JsonObject = { ...existing.servers }
    for (const name of ROBRAIN_SERVER_NAMES) delete other[name]
    if (Object.keys(other).length > 0) updated.servers = other
    else delete updated.servers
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

/** Parses an MCP config file; null when absent or empty, a reason string when not usable. */
function readMcpConfig(path: string): { cfg: JsonObject | null } | { refused: string } {
  if (!existsSync(path)) return { cfg: null }
  const raw = readFileSync(path, 'utf8')
  if (raw.trim() === '') return { cfg: null }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { refused: 'not plain JSON (comments or trailing commas?) — rewriting it would drop them' }
  }
  if (!isPlainObject(parsed)) return { refused: 'top level is not a JSON object' }
  for (const key of SERVER_MAP_KEYS) {
    if (parsed[key] !== undefined && !isPlainObject(parsed[key])) return { refused: `"${key}" is not an object` }
  }
  return { cfg: parsed }
}

/**
 * Writes or merges `<projectRoot>/.mcp.json`. A file that isn't plain JSON
 * is refused rather than rewritten (rewriting would drop its comments).
 */
export function writeRootMcpJson(projectRoot: string, opts: VSCodeWorkspaceServers): WorkspaceMcpResult {
  const path = join(projectRoot, '.mcp.json')
  const read = readMcpConfig(path)
  if ('refused' in read) return { status: 'refused', path, reason: read.refused }

  const existing = read.cfg ?? {}
  const migrated = SERVER_MAP_KEYS.some(key => {
    const map = existing[key]
    return isPlainObject(map) && ROBRAIN_SERVER_NAMES.some(n => entryNeedsMigration(map[n]))
  })

  const updated = mergeRoBrainRootServers(existing, opts)
  if (read.cfg && isDeepStrictEqual(read.cfg, updated)) {
    return { status: 'unchanged', path, migrated: false }
  }

  writeFileSync(path, JSON.stringify(updated, null, 2) + '\n', 'utf8')
  return { status: 'written', path, migrated }
}

export type McpFileCleanup =
  | { status: 'removed'; path: string; deletedFile: boolean; names: string[] }
  | { status: 'none' | 'missing'; path: string }
  | { status: 'unparseable'; path: string }

/**
 * Removes robrain-* servers from one MCP config file (under `servers` and
 * `mcpServers`). Other servers and keys stay. The file is deleted only when
 * nothing is left but empty server maps and an empty `inputs` list.
 */
function removeRoBrainFromMcpFile(path: string): McpFileCleanup {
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
  for (const key of SERVER_MAP_KEYS) {
    const map = parsed[key]
    if (!isPlainObject(map)) continue
    const next: JsonObject = { ...map }
    for (const name of ROBRAIN_SERVER_NAMES) {
      if (name in next) { delete next[name]; names.push(name) }
    }
    updated[key] = next
  }
  if (names.length === 0) return { status: 'none', path }

  const leftover = Object.entries(updated).filter(([k, v]) => !(
    ((k === 'mcpServers' || k === 'servers') && isPlainObject(v) && Object.keys(v).length === 0)
    || (k === 'inputs' && Array.isArray(v) && v.length === 0)
  ))
  if (leftover.length === 0) {
    rmSync(path)
    return { status: 'removed', path, deletedFile: true, names }
  }
  writeFileSync(path, JSON.stringify(updated, null, 2) + '\n', 'utf8')
  return { status: 'removed', path, deletedFile: false, names }
}

/**
 * Removes robrain-* from `<projectRoot>/.vscode/mcp.json`, where releases
 * 2.8.2–2.8.3 put them. Left there, VS Code would list each RoBrain tool twice
 * and mark the copies "Migration available".
 */
export function removeRoBrainFromVSCodeWorkspaceMcp(projectRoot: string): McpFileCleanup {
  return removeRoBrainFromMcpFile(join(projectRoot, '.vscode', 'mcp.json'))
}

/** True when any server in a parsed mcp.json points envFile at .env.robrain. */
function referencesEnvFile(cfg: JsonObject): boolean {
  for (const key of SERVER_MAP_KEYS) {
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
  /** Still referenced by a server in .vscode/mcp.json or .mcp.json, or one of them could not be read. */
  | 'in-use'
  /** The file was not written by RoBrain (no RoBrain header); left alone. */
  | 'not-ours'

/**
 * Deletes `<projectRoot>/.env.robrain` (written by pre-release 2.8.2 builds)
 * once no server in .vscode/mcp.json or .mcp.json uses it and it still starts
 * with the header RoBrain wrote. Its .gitignore line stays: harmless, and it
 * keeps a stray copy out of git.
 */
export function removeUnusedRoBrainEnvFile(projectRoot: string): EnvFileCleanup {
  const envPath = join(projectRoot, VSCODE_ENV_FILE)
  if (!existsSync(envPath)) return 'absent'
  for (const mcp of [join(projectRoot, '.vscode', 'mcp.json'), join(projectRoot, '.mcp.json')]) {
    if (!existsSync(mcp)) continue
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

export interface VSCodeWorkspaceWiring {
  mcp:        WorkspaceMcpResult
  /** RoBrain entries moved out of .vscode/mcp.json. Not attempted when .mcp.json was refused. */
  vscodeMcp?: McpFileCleanup
  /** Not attempted when .mcp.json was refused. */
  envFile?:   EnvFileCleanup
}

/** init-project's VS Code step: root .mcp.json, then retire .vscode/mcp.json entries and .env.robrain. */
export function wireVSCodeWorkspace(projectRoot: string, servers: VSCodeWorkspaceServers): VSCodeWorkspaceWiring {
  const mcp = writeRootMcpJson(projectRoot, servers)
  if (mcp.status === 'refused') return { mcp }
  const vscodeMcp = removeRoBrainFromVSCodeWorkspaceMcp(projectRoot)
  return { mcp, vscodeMcp, envFile: removeUnusedRoBrainEnvFile(projectRoot) }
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

/**
 * True when a repo's root .mcp.json defines a RoBrain server under
 * `mcpServers` — the file init-project writes for Copilot and Claude Code.
 */
export function rootMcpJsonHasRoBrain(projectRoot: string): boolean {
  return hasRoBrain(mapOf(readJsonObject(join(projectRoot, '.mcp.json')), 'mcpServers'))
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

/** A parsed JSON object file: null when absent, 'invalid' when not a plain JSON object. */
function readJsonObject(path: string): JsonObject | null | 'invalid' {
  if (!existsSync(path)) return null
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
    return isPlainObject(parsed) ? parsed : 'invalid'
  } catch {
    return 'invalid'
  }
}

/** One server map of a parsed config (empty when missing or not an object). */
function mapOf(cfg: JsonObject | null | 'invalid', key: (typeof SERVER_MAP_KEYS)[number]): JsonObject {
  return cfg && cfg !== 'invalid' && isPlainObject(cfg[key]) ? cfg[key] as JsonObject : {}
}

const hasRoBrain = (map: JsonObject): boolean => ROBRAIN_SERVER_NAMES.some(n => n in map)

/**
 * Doctor check for the repo's VS Code wiring. Returns null when neither the
 * root .mcp.json nor .vscode/mcp.json mentions RoBrain — the caller decides
 * whether that matters.
 * `userConfigPaths`: every VS Code user-level mcp.json (vscodeUserMcpPaths).
 */
export function checkVSCodeWorkspace(projectRoot: string, userConfigPaths: string[] | string | null): VSCodeWorkspaceCheck | null {
  const root = readJsonObject(join(projectRoot, '.mcp.json'))
  const vscode = readJsonObject(join(projectRoot, '.vscode', 'mcp.json'))
  const inVSCodeFile = hasRoBrain(mapOf(vscode, 'servers')) || hasRoBrain(mapOf(vscode, 'mcpServers'))

  if (root === 'invalid') {
    return {
      level:  'warn',
      detail: '.mcp.json is not plain JSON (comments?) — could not check it',
      hint:   'Make sure it has robrain-sensing under "mcpServers"',
    }
  }
  const servers = mapOf(root, 'mcpServers')

  if (!isPlainObject(servers['robrain-sensing'])) {
    if (!inVSCodeFile && !hasRoBrain(servers) && !hasRoBrain(mapOf(root, 'servers'))) return null
    return {
      level:  inVSCodeFile ? 'fail' : 'warn',
      detail: inVSCodeFile
        ? 'RoBrain is wired in .vscode/mcp.json, which VS Code marks "Migration available" — RoBrain now uses the root .mcp.json'
        : '.mcp.json has no robrain-sensing server under "mcpServers"',
      hint:   'Run: npx robrain init-project in this directory',
    }
  }

  const present = ROBRAIN_SERVER_NAMES.filter(n => isPlainObject(servers[n]))
  for (const name of present) {
    const entry = servers[name] as JsonObject
    if (entry.envFile !== undefined) {
      return {
        level:  'fail',
        detail: `${name} in .mcp.json uses "envFile", which GitHub Copilot ignores — the server starts without its keys`,
        hint:   'Run: npx robrain init-project in this directory (rewrites the entry)',
      }
    }
    const env = isPlainObject(entry.env) ? entry.env : {}
    const secret = SECRET_ENV_NAMES.find(k => k in env)
    if (secret) {
      return {
        level:  'fail',
        detail: `${name} in .mcp.json holds ${secret} — keys do not belong in a repo file`,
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

  if (inVSCodeFile) {
    return {
      level:  'warn',
      detail: 'RoBrain is also in .vscode/mcp.json — Copilot lists each RoBrain tool twice, and VS Code marks those copies "Migration available"',
      hint:   'Run: npx robrain init-project in this directory (removes robrain-* from .vscode/mcp.json)',
    }
  }

  const userPaths = userConfigPaths === null ? [] : Array.isArray(userConfigPaths) ? userConfigPaths : [userConfigPaths]
  const shadowing = userPaths.filter(p => vscodeConfigHasRoBrain(p))
  if (shadowing.length > 0) {
    return {
      level:  'warn',
      detail: `RoBrain is also in VS Code's user-level mcp.json (${shadowing.join(', ')}) — Copilot lists each RoBrain tool twice`,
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

  return { level: 'pass', detail: `.mcp.json — ${present.join(', ')} (keys from ~/.robrain/config.json)` }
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

// ── Claude Code: the same root .mcp.json ─────────────────────────

export type GitExcludeResult =
  /** Added this repo's .mcp.json to .git/info/exclude. */
  | 'excluded'
  /** Already excluded or ignored. */
  | 'already'
  /** git tracks .mcp.json: the team commits it, so it stays visible to git. */
  | 'tracked'
  /** Not a git repo, or git unavailable. */
  | 'no-git'
  /** A git repo, but the exclude file could not be written. */
  | 'failed'

/**
 * Keeps an untracked root .mcp.json out of git, locally: RoBrain's entries
 * hold this machine's paths (home directory, user name), which teammates
 * should not receive. Uses the repo's info/exclude, which is never committed,
 * so the repo's own .gitignore is untouched. When git already tracks .mcp.json
 * the team shares that file on purpose; it is left alone and the caller warns.
 *
 * The pattern is anchored at the repo's top level, so it also covers a
 * project inside a monorepo. git runs with fsmonitor off and a timeout, from
 * outside the repo (`-C` points it at the repo).
 */
export function excludeRootMcpJsonFromGit(projectRoot: string): GitExcludeResult {
  const git = (...args: string[]): string =>
    execFileSync('git', ['-c', 'core.fsmonitor=false', '-C', projectRoot, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 10_000,
      cwd: homedir(),
    }).trim()
  let topLevel: string
  try {
    topLevel = git('rev-parse', '--show-toplevel')
  } catch {
    return 'no-git'
  }
  const rel = relative(realpathSync(topLevel), realpathSync(projectRoot))
  if (rel.startsWith('..') || isAbsolute(rel)) return 'no-git'
  try {
    git('ls-files', '--error-unmatch', '.mcp.json')
    return 'tracked'
  } catch {
    // Not tracked: carry on.
  }
  try {
    git('check-ignore', '-q', '.mcp.json')
    return 'already'
  } catch {
    // Not ignored yet.
  }
  try {
    const exclude = resolve(projectRoot, git('rev-parse', '--git-path', 'info/exclude'))
    if (basename(exclude) !== 'exclude' || basename(dirname(exclude)) !== 'info') return 'failed'
    // Leading-slash patterns are anchored at the top level; escape glob characters in folder names.
    const pattern = '/' + [...rel.split(sep).filter(Boolean), '.mcp.json']
      .map(part => part.replace(/[\\*?[\]!# ]/g, c => `\\${c}`))
      .join('/')
    mkdirSync(dirname(exclude), { recursive: true })
    const current = existsSync(exclude) ? readFileSync(exclude, 'utf8') : ''
    const nl = current === '' || current.endsWith('\n') ? '' : '\n'
    writeFileSync(exclude, `${current}${nl}# RoBrain: .mcp.json holds this machine's paths\n${pattern}\n`, 'utf8')
    return 'excluded'
  } catch {
    return 'failed'
  }
}

/**
 * RoBrain servers in Claude Code's user-level config (~/.claude.json) whose
 * command and args differ from this repo's .mcp.json entries. Claude Code
 * warns about a server "defined in multiple scopes with different endpoints";
 * `robrain install` aligns them. Empty when they match or are absent.
 */
export function claudeCodeEndpointMismatches(claudeConfigPath: string, projectRoot: string): string[] {
  const userServers = mapOf(readJsonObject(claudeConfigPath), 'mcpServers')
  const rootServers = mapOf(readJsonObject(join(projectRoot, '.mcp.json')), 'mcpServers')
  return ROBRAIN_SERVER_NAMES.filter(name => {
    const u = userServers[name]
    const r = rootServers[name]
    if (!isPlainObject(u) || !isPlainObject(r)) return false
    return u.command !== r.command || !isDeepStrictEqual(u.args ?? [], r.args ?? [])
  })
}
