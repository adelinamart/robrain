// src/lib/env-preload.ts
// ─────────────────────────────────────────────────────────────
// ~/.robrain/mcp/robrain-env.mjs — a tiny ES module the RoBrain MCP servers
// load with `node --import <it> <server>` when an editor's config carries no
// keys (today: VS Code / GitHub Copilot's per-repo .vscode/mcp.json).
//
// It fills the URLs and keys the servers read from the environment
// (PERCEPTION_API_URL/KEY for Sensing, PLANNING_API_URL/KEY for Control) from
// ~/.robrain/config.json — the file `robrain install` writes — but only where
// the environment leaves them unset, so an editor's own env block still wins.
// It also hands ROBRAIN_PROJECT_ID to Control as PLANNING_PROJECT_ID.
//
// Why a preload and not code in each server: the Control server is a bundle
// downloaded from the Rory Plans cloud at install time, so the CLI cannot
// change how it reads its config; a preload covers Sensing and Control the
// same way, and `--import` keeps the server as Node's main module.
//
// Why not envFile: Copilot's agent harness ignores envFile, and VS Code flags
// such servers "Partially supported" (VS Code 1.149+).
// ─────────────────────────────────────────────────────────────

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs'
import { homedir } from 'os'
import { dirname, join } from 'path'
import { pathToFileURL } from 'url'

/** Default location: next to the Sensing and Control bundles. */
export const ENV_PRELOAD_PATH = join(homedir(), '.robrain', 'mcp', 'robrain-env.mjs')

/**
 * Source of the preload. Plain JavaScript, no dependencies, never throws:
 * a missing or unreadable config.json just leaves the environment as it is
 * (the servers then report "unavailable" on each call, as before).
 */
export const ENV_PRELOAD_SOURCE = `// RoBrain MCP env preload — written by \`robrain install\` / \`robrain init-project\`.
// Loaded as: node --import <this file> <RoBrain MCP server>
// Fills RoBrain URLs and keys from ~/.robrain/config.json where the
// environment leaves them unset (the editor's own env always wins).
// Holds no secrets itself. Safe to delete: the next init-project rewrites it.
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const env = process.env
const unset = (key) => env[key] === undefined || env[key].trim() === ''
const fill = (key, value) => {
  if (unset(key) && typeof value === 'string' && value.trim() !== '') env[key] = value
}

let cfg = {}
try {
  cfg = JSON.parse(readFileSync(env.ROBRAIN_CONFIG_PATH || join(homedir(), '.robrain', 'config.json'), 'utf8')) ?? {}
} catch {
  // No config.json (not installed yet, or unreadable): leave env untouched.
}

fill('PERCEPTION_API_URL', cfg.perceptionUrl)
fill('PERCEPTION_API_KEY', cfg.perceptionKey)
fill('PLANNING_API_URL', cfg.planningUrl)
fill('PLANNING_API_KEY', cfg.planningKey || cfg.token)
if (cfg.thin === true) fill('ROBRAIN_MODE', 'cloud')
// Control reads its project id as PLANNING_PROJECT_ID / RORYPLANS_PROJECT_ID.
if (unset('RORYPLANS_PROJECT_ID')) fill('PLANNING_PROJECT_ID', env.ROBRAIN_PROJECT_ID)
`

/** The `--import` argument for a preload path: a file: URL, which Node accepts on every OS. */
export function envPreloadImportSpecifier(preloadPath: string = ENV_PRELOAD_PATH): string {
  return pathToFileURL(preloadPath).href
}

/** Writes the preload when missing or different. */
export function ensureEnvPreload(preloadPath: string = ENV_PRELOAD_PATH): 'written' | 'unchanged' {
  const current = existsSync(preloadPath) ? readFileSync(preloadPath, 'utf8') : null
  if (current === ENV_PRELOAD_SOURCE) return 'unchanged'
  mkdirSync(dirname(preloadPath), { recursive: true })
  writeFileSync(preloadPath, ENV_PRELOAD_SOURCE, 'utf8')
  return 'written'
}
