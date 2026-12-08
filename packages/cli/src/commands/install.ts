// src/commands/install.ts
// ─────────────────────────────────────────────────────────────
// robrain install [--token TOKEN] [--editor claude-code|cursor|copilot|codex]
//
// 1. Authenticate with Rory Plans
// 2. Fetch provisioned API URLs + keys
// 3. Prompt for embedding provider if not set
// 4. Detect editors (or use --editor flag)
// 5. Write MCP config to each detected editor
// 6. Save config to ~/.robrain/config.json
// ─────────────────────────────────────────────────────────────

import chalk    from 'chalk'
import { createSpinner } from '../lib/spinner.js'
import prompts  from 'prompts'
import { readConfig, writeConfig, mergeConfig, resolveInstallId } from '../lib/config.js'
import { validateToken, fetchProvisionedConfig, type ProvisionedConfig, type PlanRequirement } from '../lib/auth.js'
import {
  resolveEditorsForInstall,
  resolveLlmProviderFromEnv,
  resolveOpenAiBaseUrlFromEnv,
  usingLocalOpenAi,
  writeMcpConfig,
  undetectedInstallableEditors,
  EDITOR_LABELS,
  type McpWriteOptions,
} from '../lib/editor.js'
import {
  ensureSensingMcpBundle,
  ensureSensingMcpBundleFromPackage,
  controlBundleReady,
  sensingBundleReady,
  McpBundleError,
} from '../lib/mcp-bundle.js'
import { installCodexHooks } from '../lib/codex-hooks.js'
import { removeRoBrainFromVSCodeUserConfigs, type UserConfigCleanup } from '../lib/vscode-workspace.js'
import { ensureEnvPreload, envPreloadImportSpecifier } from '../lib/env-preload.js'
import { downloadControlBundle } from '../lib/control-bundle.js'
import { initProjectCommand }                                   from './init-project.js'
import {
  inferLocalRobrainMonorepoRoot,
  inferRobrainMonorepoRootFromCwd,
  loadCliEnv,
  readDotenvKey,
} from '../lib/load-env.js'
import { join }                                                  from 'path'
import { homedir }                                               from 'os'

const ROBRAIN_MCP_DIR = join(homedir(), '.robrain', 'mcp')

interface InstallOptions {
  token?:         string
  editor?:        string
  selfHosted?:    boolean
  perceptionUrl?: string
  /** Path to the robrain monorepo root — used to link/copy built sensing-mcp into ~/.robrain/mcp */
  repoRoot?:      string
  /** Do not run `init-project` in cwd after a successful install */
  skipInitProject?: boolean
}

/** Materialize Codex hook scripts when Codex is in the install set; warn on failure. */
function resolveCodexHooksForInstall(
  editors: Array<{ editor: string }>,
): string | undefined {
  if (!editors.some(e => e.editor === 'codex')) return undefined
  const dir = installCodexHooks()
  if (!dir) {
    console.log(chalk.yellow(
      '  ⚠ Codex hooks were not installed — hook scripts not found in this CLI package.\n' +
      '    MCP config was written; re-run after: npm install -g robrain@latest (or pnpm build in a clone).',
    ))
    console.log()
  }
  return dir
}

/**
 * The account is real, the plan doesn't include RoBrain cloud. Says what to do
 * about it — and that self-hosting is a complete, free alternative rather than
 * a downgrade, since nothing here is a dead end.
 */
export function printPlanRequired(req: PlanRequirement): void {
  const current = req.currentPlan ? ` (you're on ${req.currentPlan})` : ''
  console.log()
  console.log(chalk.yellow(`  RoBrain cloud isn't included in your plan${current}.`))
  console.log(chalk.dim(
    req.requiredPlan
      ? `  It needs ${req.requiredPlan} or higher.`
      : '  It comes with every paid plan.',
  ))
  console.log()
  if (req.trialAvailable) {
    console.log('  ' + chalk.bold('Try it free for 14 days') + chalk.dim(' — no charge until the trial ends:'))
  } else {
    console.log('  ' + chalk.bold('Upgrade your plan:'))
  }
  console.log('  → ' + chalk.cyan('https://roryplans.ai/pricing'))
  console.log()
  console.log(chalk.dim('  Or self-host for free — same capture, same vetoes, your own Postgres:'))
  console.log('  → ' + chalk.cyan('npx robrain up') + chalk.dim(' then ') + chalk.cyan('npx robrain install --self-hosted'))
  console.log()
}

/**
 * Name the supported editors install did NOT wire because they have no config
 * footprint yet. An editor that is installed but never launched (Cursor
 * creates `~/.cursor` on first run) is invisible to detection — without this
 * hint the skip is silent and looks like a broken install.
 */
function printUndetectedEditorHints(): void {
  const missing = undetectedInstallableEditors()
  if (missing.length === 0) return
  console.log(chalk.dim('  Not detected: ') + missing.map(e => EDITOR_LABELS[e]).join(chalk.dim(', ')))
  console.log(chalk.dim('  An editor never launched has no config footprint — wire one explicitly, e.g. ')
    + chalk.cyan(`npx robrain install --editor ${missing[0]}`))
}

async function chainInitAfterInstall(opts: InstallOptions): Promise<void> {
  if (opts.skipInitProject) {
    console.log(chalk.yellow('\n  ⚠ Skipped automatic init-project (--skip-init-project).'))
    console.log(chalk.dim('  Run ') + chalk.cyan('npx robrain init-project') + chalk.dim(' in each repo where you want RoBrain memory.\n'))
    return
  }
  console.log()
  console.log(chalk.bold('  Registering this directory with Perception'))
  console.log(chalk.dim(`  Working directory: ${process.cwd()}`))
  console.log()
  try {
    await initProjectCommand({ nonInteractive: true })
  } catch {
    console.log(chalk.yellow('  ⚠ Automatic init-project failed or was interrupted.'))
    console.log(chalk.dim('  From your project root, run: ') + chalk.cyan('npx robrain init-project') + chalk.dim('\n'))
  }
}

function resolveRepoRoot(opts: InstallOptions): string | undefined {
  return opts.repoRoot ?? process.env.ROBRAIN_REPO
}

function prepareMcpBundles(opts: InstallOptions): void {
  const repoRoot = resolveRepoRoot(opts)

  // Explicit --repo-root / ROBRAIN_REPO is a dev override: link the clone's build.
  if (repoRoot) {
    try {
      ensureSensingMcpBundle(repoRoot, ROBRAIN_MCP_DIR)
      return
    } catch (e) {
      if (e instanceof McpBundleError) {
        console.log(chalk.red(`\n  ✗ ${e.message}\n`))
        process.exit(1)
      }
      throw e
    }
  }

  // Default path: copy the @robrain/sensing-mcp package that ships with the CLI —
  // works from a bare `npx robrain install`, no clone or pnpm build required.
  if (ensureSensingMcpBundleFromPackage(ROBRAIN_MCP_DIR)) return

  // Package not resolvable (source-tree run without a built workspace); keep any
  // previously materialized bundle rather than failing the whole install.
  if (sensingBundleReady(ROBRAIN_MCP_DIR)) return

  console.log(chalk.red('\n  ✗ Sensing MCP bundle missing.'))
  console.log(chalk.dim('    Expected: ') + join(ROBRAIN_MCP_DIR, 'sensing', 'dist', 'index.js'))
  console.log(chalk.dim('\n    Fix: run ') + chalk.cyan('npx robrain@latest install') + chalk.dim(' (bundles the Sensing server),'))
  console.log(chalk.dim('    or from a robrain clone run ') + chalk.cyan('pnpm install') + chalk.dim(' + ') + chalk.cyan('pnpm build') + chalk.dim(', then'))
  console.log(chalk.dim('    reinstall with ') + chalk.cyan('npx robrain install --repo-root /path/to/robrain') + chalk.dim(' (or set ') + chalk.cyan('ROBRAIN_REPO') + chalk.dim(')\n'))
  process.exit(1)
}

export async function installCommand(opts: InstallOptions): Promise<void> {
  console.log()
  console.log(chalk.bold('  RoBrain') + chalk.dim(' — institutional memory for AI coding agents'))
  console.log(chalk.dim('  by roryplans.ai\n'))

  // ── Self-hosted mode — skip Rory Plans auth entirely ──────
  if (opts.selfHosted) {
    prepareMcpBundles(opts)
    return installSelfHosted(opts)
  }

  prepareMcpBundles(opts)

  // ── Cloud mode — authenticate with Rory Plans ─────────────
  let token = opts.token ?? readConfig().token

  if (!token) {
    console.log(chalk.dim('  Get your token at: ') + chalk.cyan('https://roryplans.ai/settings/api\n'))

    const { inputToken } = await prompts({
      type:    'password',
      name:    'inputToken',
      message: 'Rory Plans API token:',
    })

    if (!inputToken) {
      console.log(chalk.red('\n  ✗ No token provided. Exiting.'))
      process.exit(1)
    }
    token = inputToken as string
  }

  // ── Step 2: Validate token ─────────────────────────────────
  const spinner = createSpinner({ text: 'Connecting to roryplans.ai...', color: 'green' }).start()

  const authResult = await validateToken(token)
  if (authResult.planRequired) {
    spinner.stop()
    printPlanRequired(authResult.planRequired)
    process.exit(1)
  }
  if (!authResult.ok) {
    spinner.fail(chalk.red(`Authentication failed: ${authResult.error}`))
    console.log(chalk.dim('\n  Create an account at https://roryplans.ai'))
    process.exit(1)
  }

  spinner.succeed(`Authenticated as ${chalk.bold(authResult.email)}`)

  // ── Step 3: Fetch provisioned config ───────────────────────
  // The install id gives this machine its own cloud key, so installing here
  // leaves the user's other machines signed in. Saved in step 7 with the
  // rest of the config.
  const installId = resolveInstallId(readConfig())
  spinner.start('Fetching provisioned API config...')
  const provision = await fetchProvisionedConfig(token, installId)

  // A valid login on a plan without RoBrain cloud arrives here: the token is
  // fine, there is simply nothing to provision. "Contact support" would be the
  // wrong answer to a billing question.
  if (provision.planRequired) {
    spinner.stop()
    printPlanRequired(provision.planRequired)
    process.exit(1)
  }

  const provisioned = provision.config
  if (!provisioned) {
    spinner.fail('Could not fetch provisioned config. Contact support@roryplans.ai')
    process.exit(1)
  }

  spinner.succeed('API endpoints configured')

  // ── Step 3b: Control MCP bundle (cloud-only, fail-soft) ────
  // The Control server ships from the cloud API, not the OSS repo. Download
  // it before the includeControl check below so a fresh install registers
  // robrain-control in the same pass. Bearer: planningKey — the same key the
  // control env wiring writes (PLANNING_API_KEY); the login token works too
  // (both auth planes hit the same middleware), so fall back to it.
  // Re-running install refreshes the bundle when the server sha differs.
  // ANY failure warns and continues: controlBundleReady() stays false and
  // the install completes Sensing-only.
  spinner.start('Downloading Control MCP bundle...')
  const controlDownload = await downloadControlBundle({
    baseUrl:       provisioned.planningUrl,
    token:         provisioned.planningKey || token,
    robrainMcpDir: ROBRAIN_MCP_DIR,
  })
  if (controlDownload.ok) {
    spinner.succeed(controlDownload.updated
      ? `Control MCP bundle installed (v${controlDownload.meta.version})`
      : `Control MCP bundle up to date (v${controlDownload.meta.version})`)
  } else {
    spinner.warn('Control MCP unavailable — continuing without automatic injection')
    console.log(chalk.dim(`    (${controlDownload.reason})`))
  }

  // ── Step 4: Embedding provider — none needed (cloud thin client) ─
  // Cloud Sensing runs as a thin client: raw turns ship to Perception with
  // needs_classification=true and server-side calibrated re-extraction
  // classifies them. No embedding or LLM key is prompted for or stored;
  // provisioned.embeddingProvider is kept for display only.

  // ── Step 5: Detect / select editors ───────────────────────
  let editorsToConfig = resolveEditorsForInstall(opts)
  if (opts.editor && editorsToConfig.length === 0) {
    console.log(chalk.red(`\n  ✗ Unknown or unavailable editor: ${opts.editor}`))
    console.log(chalk.dim('  Use: claude-code | cursor | copilot | codex\n'))
    process.exit(1)
  }
  if (!opts.editor && editorsToConfig.length > 1) {
    console.log()
    const { chosen } = await prompts({
      type:    'multiselect',
      name:    'chosen',
      message: 'Configure RoBrain for which editors?',
      choices: editorsToConfig.map(e => ({ title: e.label, value: e.editor, selected: true })),
    })
    editorsToConfig = editorsToConfig.filter(e => (chosen as string[]).includes(e.editor))
  }

  // ── Step 6: Write MCP configs ──────────────────────────────
  spinner.start('Writing MCP configuration...')

  const includeControl = controlBundleReady(ROBRAIN_MCP_DIR)

  // The preload lets keyless repo entries (root .mcp.json, read by Copilot and
  // Claude Code) find their keys; Claude Code's user-level entries start node
  // the same way so both scopes share one endpoint.
  ensureEnvPreload()
  const mcpOpts = {
    ...buildCloudMcpOptions(provisioned, {
      includeControl,
      codexHooksDir: resolveCodexHooksForInstall(editorsToConfig),
    }),
    envPreloadImport: envPreloadImportSpecifier(),
  }

  let vscodeCleanup: Array<{ path: string; result: UserConfigCleanup }> = []
  for (const editor of editorsToConfig) {
    if (editor.editor === 'copilot') {
      // Cloud installs wire VS Code per repo (init-project → root .mcp.json).
      // A user-level file would register RoBrain in every workspace of a VS
      // Code profile, and VS Code prefers it over a repo's same-named entry —
      // so remove it from every profile's user-level mcp.json, not just
      // Default's. The repo entries read their keys through the env preload.
      vscodeCleanup = removeRoBrainFromVSCodeUserConfigs(editor.configPath)
      continue
    }
    writeMcpConfig(editor.configPath, mcpOpts, editor.editor)
  }

  if (!includeControl) {
    console.log(chalk.yellow(
      '  ⚠ robrain-control was not registered — no Control MCP bundle under ~/.robrain/mcp/control.\n' +
      '    OSS/manual retrieval: use robrain inject. Rory Plans cloud supplies Control for auto-injection.',
    ))
    console.log()
  }

  // ── Step 7: Save local config ──────────────────────────────
  writeConfig({
    token,
    email:             authResult.email,
    thin:              true,
    perceptionUrl:     provisioned.perceptionUrl,
    perceptionKey:     provisioned.perceptionKey,
    planningUrl:       provisioned.planningUrl,
    planningKey:       provisioned.planningKey,
    // Display only (status) — the thin client never embeds locally.
    ...(provisioned.embeddingProvider ? { embeddingProvider: provisioned.embeddingProvider } : {}),
    installedAt:       new Date().toISOString(),
    version:           '2.8.6',
    installId,
  })

  spinner.succeed('MCP servers configured')

  // ── Done ───────────────────────────────────────────────────
  console.log()
  console.log(chalk.green('  ✓ RoBrain installed successfully\n'))
  console.log(chalk.dim('  Configured for: ') + editorsToConfig.map(e => e.label).join(', '))
  printUndetectedEditorHints()
  console.log(chalk.dim('  Cloud thin client: classification runs server-side — no local API keys needed.'))
  if (editorsToConfig.some(e => e.editor === 'copilot')) {
    console.log(chalk.dim('  GitHub Copilot (VS Code) is wired per repo: ') + chalk.cyan('npx robrain init-project')
      + chalk.dim(' in each repo writes the root .mcp.json (read by Copilot and Claude Code).'))
    for (const { path, result } of vscodeCleanup) {
      if (result === 'removed') {
        console.log(chalk.dim(`  Removed RoBrain from VS Code's user-level ${path} (it would override each repo's .mcp.json).`))
      } else if (result === 'unparseable') {
        console.log(chalk.yellow(`  ⚠ ${path} is not plain JSON — left untouched. Remove any robrain-* servers from it by hand.`))
      }
    }
  }
  console.log()

  await chainInitAfterInstall(opts)
}

/** @internal Exported for unit tests.
 * Cloud (Rory Plans) installs wire Sensing as a thin client: raw turns ship
 * to Perception with needs_classification=true and classification runs
 * server-side, so no embedding/LLM keys are collected, read from env, or
 * written into editor configs (see buildSensingMcpEnv thin mode). */
export function buildCloudMcpOptions(
  provisioned: ProvisionedConfig,
  extras: { includeControl: boolean; codexHooksDir?: string },
): McpWriteOptions {
  return {
    sensingMcpPath:    join(ROBRAIN_MCP_DIR, 'sensing', 'dist', 'index.js'),
    controlMcpPath:    join(ROBRAIN_MCP_DIR, 'control', 'dist', 'index.js'),
    anthropicKey:      '',                                      // ignored in thin mode
    perceptionUrl:     provisioned.perceptionUrl,
    perceptionKey:     provisioned.perceptionKey,
    planningUrl:       provisioned.planningUrl,
    planningKey:       provisioned.planningKey,
    embeddingProvider: provisioned.embeddingProvider ?? '',     // display only
    embeddingKey:      '',
    thin:              true,
    includeControl:    extras.includeControl,
    codexHooksDir:     extras.codexHooksDir,
  }
}

// ── Self-hosted install ────────────────────────────────────────
// Skips Rory Plans auth. Points Sensing MCP at a local
// Perception instance started with pnpm docker:up.

async function installSelfHosted(opts: InstallOptions): Promise<void> {
  // Re-merge `.env` after resolving clone root: `preAction` only had `--repo-root` /
  // ROBRAIN_REPO; infer the monorepo when running `node …/packages/cli/bin/robrain.js`
  // from a checkout so PERCEPTION_API_KEY matches docker-compose (repo `.env`).
  const cloneRootForEnv =
    resolveRepoRoot(opts) ??
    inferLocalRobrainMonorepoRoot() ??
    inferRobrainMonorepoRootFromCwd()
  loadCliEnv(cloneRootForEnv)

  const perceptionUrl = opts.perceptionUrl ?? 'http://127.0.0.1:3001'

  console.log(chalk.bold('  Self-hosted mode\n'))
  console.log(chalk.dim('  Sensing MCP will connect to: ') + chalk.cyan(perceptionUrl))
  console.log(chalk.dim('  Make sure Perception is running: ') + chalk.cyan('pnpm docker:up\n'))

  const envProvider = process.env.EMBEDDING_PROVIDER
  let provider: string
  if (envProvider === 'openai' || envProvider === 'voyage' || envProvider === 'cohere') {
    provider = envProvider
    console.log(chalk.dim(`  Using EMBEDDING_PROVIDER from environment (${provider})`))
    console.log(chalk.dim('  Must match the repo-root `.env` used by `pnpm docker:up`.\n'))
  } else {
    const { provider: choice } = await prompts({
      type:    'select',
      name:    'provider',
      message: 'Embedding provider (must match repo-root `.env` for `pnpm docker:up`):',
      choices: [
        { title: 'OpenAI  text-embedding-3-small', value: 'openai'  },
        { title: 'Voyage  voyage-3-lite',           value: 'voyage'  },
        { title: 'Cohere  embed-english-v3.0',       value: 'cohere'  },
      ],
    })
    provider = choice as string
  }

  const keyName  = { openai: 'OPENAI_API_KEY', voyage: 'VOYAGE_API_KEY', cohere: 'COHERE_API_KEY' }[provider] ?? 'EMBEDDING_API_KEY'

  // Docker URL (OPENAI_BASE_URL only) + host URL (prefer OPENAI_HOST_BASE_URL).
  // Sensing MCP gets both so preferHost works outside the clone (mcp.json-only env).
  const openaiBaseUrl = usingLocalOpenAi()
    ? (process.env.OPENAI_BASE_URL?.trim()
      ? resolveOpenAiBaseUrlFromEnv()
      : undefined)
    : undefined
  const openaiHostBaseUrl = process.env.OPENAI_HOST_BASE_URL?.trim()
    ? resolveOpenAiBaseUrlFromEnv(process.env, { preferHost: true })
    : undefined
  const localOpenAiUrl = openaiHostBaseUrl
    ?? (usingLocalOpenAi() ? resolveOpenAiBaseUrlFromEnv(process.env, { preferHost: true }) : undefined)

  let embKey = process.env[keyName] ?? ''
  if (embKey) {
    console.log(chalk.dim(`  Using ${keyName} from environment`))
  } else if (provider === 'openai' && localOpenAiUrl) {
    console.log(chalk.dim(`  ${keyName} not needed — local server via ${localOpenAiUrl}`))
  } else {
    const answer = await prompts({ type: 'password', name: 'embKey', message: `${keyName}:` })
    embKey = answer.embKey as string
  }

  const llmProvider = resolveLlmProviderFromEnv()
  if (llmProvider === 'openai') {
    console.log(chalk.dim('  Using LLM_PROVIDER=openai from environment'))
  }

  let openaiKey = process.env.OPENAI_API_KEY ?? ''
  if (llmProvider === 'openai') {
    if (!openaiKey && provider === 'openai') {
      openaiKey = embKey
    } else if (openaiKey) {
      console.log(chalk.dim('  Using OPENAI_API_KEY from environment (LLM)'))
    } else if (localOpenAiUrl) {
      console.log(chalk.dim(`  OPENAI_API_KEY not needed — local server via ${localOpenAiUrl}`))
    } else {
      const answer = await prompts({
        type:    'password',
        name:    'openaiKey',
        message: 'OPENAI_API_KEY (for Sensing decision extraction):',
      })
      openaiKey = answer.openaiKey as string
    }
  }

  let anthropicKey = ''
  if (llmProvider === 'anthropic') {
    anthropicKey = process.env.ANTHROPIC_API_KEY ?? ''
    if (anthropicKey) {
      console.log(chalk.dim('  Using ANTHROPIC_API_KEY from environment'))
    } else {
      const answer = await prompts({
        type:    'password',
        name:    'anthropicKey',
        message: 'ANTHROPIC_API_KEY (for Sensing classifiers):',
      })
      anthropicKey = answer.anthropicKey as string
    }
  } else {
    console.log(chalk.dim('  Skipping ANTHROPIC_API_KEY (LLM_PROVIDER=openai)'))
  }

  let editorsToConfig = resolveEditorsForInstall(opts)
  if (opts.editor && editorsToConfig.length === 0) {
    console.log(chalk.red(`\n  ✗ Unknown or unavailable editor: ${opts.editor}`))
    console.log(chalk.dim('  Use: claude-code | cursor | copilot | codex'))
    console.log(chalk.dim('  For copilot, install VS Code first.\n'))
    process.exit(1)
  }

  const spinner = createSpinner('Writing MCP configuration...').start()

  // Same Perception key the CLI uses (init-project, review, inject). Self-hosted
  // install must not write PERCEPTION_API_KEY: "" into editor MCP configs — that
  // breaks Sensing against OSS Perception while other commands still work.
  const cfg = readConfig()
  // Repo `.env` wins (same file as `pnpm docker:up`): stale ~/.robrain/config.json or
  // shell must not override the key Perception already uses in Docker.
  const perceptionKeyFromRepo = cloneRootForEnv
    ? readDotenvKey(cloneRootForEnv, 'PERCEPTION_API_KEY')
    : undefined
  const perceptionKey =
    (perceptionKeyFromRepo?.trim() ? perceptionKeyFromRepo.trim() : '') ||
    (cfg.perceptionKey?.trim() ? cfg.perceptionKey : '') ||
    (process.env.PERCEPTION_API_KEY?.trim() ?? '') ||
    ''

  const mcpOpts = {
    sensingMcpPath:    join(ROBRAIN_MCP_DIR, 'sensing', 'dist', 'index.js'),
    controlMcpPath:    join(ROBRAIN_MCP_DIR, 'control', 'dist', 'index.js'),
    anthropicKey,
    perceptionUrl,
    perceptionKey,
    planningUrl:       '',    // no Planning in self-hosted OSS
    planningKey:       '',
    embeddingProvider: provider,
    embeddingKey:      embKey,
    llmProvider,
    openaiKey:         llmProvider === 'openai' ? openaiKey : undefined,
    openaiBaseUrl,
    openaiHostBaseUrl,
    includeControl:    false as const,
    codexHooksDir:     resolveCodexHooksForInstall(editorsToConfig),
  }

  for (const editor of editorsToConfig) {
    writeMcpConfig(editor.configPath, mcpOpts, editor.editor)
  }

  if (!perceptionKey) {
    console.log(chalk.yellow(
      '  ⚠ PERCEPTION_API_KEY is empty — Sensing MCP cannot talk to Perception (401).\n' +
      '    Put PERCEPTION_API_KEY in the clone `.env` (same file as `pnpm docker:up`).\n' +
      '    Global CLI (`npm i -g robrain`): run install from the clone directory, or pass ' +
      chalk.cyan('--repo-root /path/to/robrain') + chalk.yellow(' so that `.env` can be read.\n') +
      '    Or set perceptionKey in ~/.robrain/config.json / export PERCEPTION_API_KEY, then re-run install.',
    ))
    console.log()
  }

  mergeConfig({
    perceptionUrl,
    ...(perceptionKey ? { perceptionKey } : {}),
    embeddingProvider: provider,
    installedAt:       new Date().toISOString(),
    version:           '2.8.6',
    selfHosted:        true,
  })

  spinner.succeed('MCP servers configured for self-hosted mode')

  console.log()
  console.log(chalk.green('  ✓ RoBrain (self-hosted) installed\n'))
  console.log(chalk.dim('  Configured for: ') + editorsToConfig.map(e => e.label).join(', '))
  printUndetectedEditorHints()
  console.log(chalk.dim('  Perception: ') + chalk.cyan(perceptionUrl))
  console.log(chalk.dim('  Planning + Control injection: ') + chalk.yellow('not available in self-hosted OSS'))
  console.log()
  console.log(chalk.dim('  Context retrieval: use ') + chalk.cyan('npx robrain inject') + chalk.dim(' to get context for manual paste'))
  console.log()

  await chainInitAfterInstall(opts)

  console.log(chalk.dim('  Want automatic injection without pasting?'))
  console.log(chalk.dim('  → ') + chalk.cyan('roryplans.ai') + chalk.dim(' — Control MCP handles it automatically'))
  console.log()
}
