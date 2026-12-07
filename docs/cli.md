# CLI reference

Install details, editor setup, and the full command table.

[← Back to README](https://github.com/adelinamart/robrain)

## Install and setup

`pnpm docker:up` brings up Postgres + Perception in the background; the user-facing surfaces are Sensing and the `robrain` CLI. `npx robrain init-project` writes the project instructions that tell each editor's agent to call the Sensing tools at session start and end (`CLAUDE.md`, `AGENTS.md` for Codex, and `.cursor/rules/robrain.mdc` when Cursor is installed).

Self-hosted setup usually needs two keys: **`ANTHROPIC_API_KEY`** for extraction and one embedding-provider key for semantic retrieval. If that surprises you, see [Why are there two API keys in self-hosted mode?](https://github.com/adelinamart/robrain/blob/main/docs/concepts.md#why-are-there-two-api-keys-in-self-hosted-mode). For a setup with **no cloud API keys** (Ollama / LM Studio / vLLM), see [Fully-local LLM](#fully-local-llm-ollama--lm-studio--vllm).

#### No clone needed (`robrain up`)

The fastest path — no git clone, no `pnpm build`:

```bash
export ANTHROPIC_API_KEY=... OPENAI_API_KEY=...   # or add them to ~/.robrain/stack/.env after the first run
npx robrain@latest up                             # Postgres + Perception from ghcr.io
npx robrain install --self-hosted                 # wire Sensing MCP into your editors
cd /path/to/your/project && npx robrain init-project
```

`robrain up` writes a managed stack under **`~/.robrain/stack/`**:

| File | Role |
|------|------|
| `docker-compose.yml` | Regenerated every run — do not edit |
| `schema.sql` | Extracted from the Perception image (version-matched) |
| `.env` | Your secrets — auto-generated once, never overwritten |

Default image: `ghcr.io/adelinamart/robrain-perception:<cli-version>`. Override with `--tag` or `--image`:

```bash
npx robrain up --tag latest
npx robrain up --image ghcr.io/adelinamart/robrain-perception:2.3.0
```

Stop the stack (data volume preserved):

```bash
npx robrain down
```

`robrain up` and the repo-clone flow (`pnpm docker:up`) are the **same compose project** (`robrain`) with the same container names and Postgres volume (`robrain_postgres_data`), so you can switch paths without losing data — copy `POSTGRES_PASSWORD` and `PERCEPTION_API_KEY` from your existing `.env` into `~/.robrain/stack/.env` if you migrate. Stacks started before v2.3.9 belong to a different compose project; `robrain up` detects their containers and prints the one-time removal command (the data volume is preserved).

`robrain install --self-hosted` copies the bundled `@robrain/sensing-mcp` package into `~/.robrain/mcp/sensing` — no clone required. `robrain install --hermes` materializes the bundled Hermes memory-provider plugin into `$HERMES_HOME/plugins/robrain` (default `~/.hermes`) the same way — see [integrations/hermes](../integrations/hermes/robrain/README.md); combine with `--self-hosted` to do both in one run. Pass **`--repo-root`** (or set `ROBRAIN_REPO`) when developing in the monorepo; that **replaces** any package-copied bundle with a symlink into your clone (macOS/Linux) or a fresh copy (Windows).

#### Portable MCP config (`robrain mcp`)

For [MCP directory listings](distribution/mcp-directories.md) or a hand-written `mcp.json`, launch Sensing without running install:

```json
{ "mcpServers": { "robrain-sensing": {
    "command": "npx", "args": ["-y", "robrain", "mcp"]
} } }
```

After `npx robrain up`, `robrain mcp` reads Perception URL and API key from `~/.robrain/config.json`. Add an `env` block with `PERCEPTION_API_URL` / `PERCEPTION_API_KEY` to override. For full editor wiring (LLM + embedding keys in the MCP env block), use `npx robrain install` instead — it writes editor-specific configs under `~/.cursor/mcp.json`, `~/.claude.json`, etc.

#### From a clone instead (development)

- Docker + Docker Compose
- Node.js **18.18+** (older 18.x + npm 9.6 can break `npx` bin permissions; upgrade Node or use `pnpm dlx robrain`), pnpm
- Anthropic API key (for Haiku extraction)
- OpenAI, Voyage, or Cohere API key (for embeddings)

From the repository root:

```bash
git clone https://github.com/adelinamart/robrain
cd robrain
cp .env.example .env
```

Edit `.env` at the repo root (the same keys power Perception in Docker and the CLI install prompts). Paste real keys from [Anthropic](https://console.anthropic.com) and your embedding provider — do not commit that file.

```
ANTHROPIC_API_KEY=
EMBEDDING_PROVIDER=openai
OPENAI_API_KEY=
```

Keep `EMBEDDING_PROVIDER` identical between this file and what you select when running install (or set `EMBEDDING_PROVIDER` in `.env` and install will pick it up without prompting).

#### Fully-local LLM (Ollama / LM Studio / vLLM)

Run extraction, chat, and embeddings against a local OpenAI-compatible server — no Anthropic or OpenAI cloud keys required.

**Why two base URLs?** Perception runs in Docker; Sensing MCP and Synthesis run on the host. One shared `.env` cannot use a single `localhost` URL for both:

| Process | Needs |
|---------|--------|
| Perception (Docker) | `host.docker.internal` to reach the LLM server on your machine |
| Sensing / Synthesis / `robrain doctor` (host) | `127.0.0.1` — Node `fetch` often fails on `host.docker.internal` |

Use **your** server’s host port and **whatever models it serves**. The placeholders below are required in shape only — replace `<port>`, `<chat-model>`, and `<embedding-model>`. Keep the `/v1` suffix. Common defaults: Ollama `11434`, LM Studio `1234`, vLLM `8000`.

```bash
LLM_PROVIDER=openai
EMBEDDING_PROVIDER=openai
# OPENAI_API_KEY=          # optional — local servers usually ignore auth

# Perception in Docker → host machine
OPENAI_BASE_URL=http://host.docker.internal:<port>/v1
# Sensing / Synthesis / doctor on the host
OPENAI_HOST_BASE_URL=http://127.0.0.1:<port>/v1

# Models your local server actually exposes (names from `ollama list`, LM Studio, etc.)
OPENAI_LLM_MODEL=<chat-model>
OPENAI_EMBEDDING_MODEL=<embedding-model>
```

Ollama-shaped **example** (not required — swap port/models for yours):

```bash
OPENAI_BASE_URL=http://host.docker.internal:11434/v1
OPENAI_HOST_BASE_URL=http://127.0.0.1:11434/v1
OPENAI_LLM_MODEL=llama3.2:3b
OPENAI_EMBEDDING_MODEL=nomic-embed-text
```

Host-only (no Docker Perception) can set a single `OPENAI_BASE_URL=http://127.0.0.1:<port>/v1` and leave `OPENAI_HOST_BASE_URL` unset.

**Clone path**

```bash
# 1. Start your local server and pull/load the chat + embedding models you chose
#    e.g. ollama pull <chat-model> && ollama pull <embedding-model>

# 2. Put the variables above in repo-root .env (see .env.example)
pnpm docker:up:build          # rebuild Perception so it picks up the env
pnpm install:self-hosted      # writes BOTH URLs into editor MCP env
npx robrain init-project

# 3. Fully quit and reopen the editor (Cmd-Q) so MCP reloads env
```

**No-clone path (`robrain up`)**

Put the same variables in `~/.robrain/stack/.env` (created on first `robrain up`), then:

```bash
npx robrain@latest up
npx robrain install --self-hosted
cd /path/to/your/project && npx robrain init-project
```

`install` copies `OPENAI_BASE_URL` and `OPENAI_HOST_BASE_URL` into `~/.cursor/mcp.json`, `~/.claude.json`, and `~/.codex/config.toml` so Sensing outside the clone does not rely on the repo `.env`.

**Verify**

```bash
# Perception should show your Docker-side URL
docker exec robrain-perception printenv OPENAI_BASE_URL
curl -sf http://127.0.0.1:3001/health

# Doctor (from the clone / stack .env) should treat the local server as keyless
npx robrain doctor

# Host-side LLM path
pnpm synthesis:dry-run    # clone path
```

Editor MCP env should contain both URLs:

```bash
python3 -c "import json; print(json.load(open('$HOME/.cursor/mcp.json'))['mcpServers']['robrain-sensing']['env'])"
```

**Embedding dimensions:** the pgvector column is fixed at **1536**. Shorter vectors are zero-padded; longer ones are truncated. Prefer a model that emits 1536 dims, or a matryoshka-capable model with `OPENAI_EMBEDDING_DIMENSIONS=1536`. Changing the embedding model after decisions exist requires re-embedding — see [`.env.example`](../.env.example).

#### What `init-project` writes

`robrain init-project` writes mode-aware instructions:

- **Free / self-hosted** (`robrain install --self-hosted`): generated `CLAUDE.md` / Cursor rule / `AGENTS.md` (Codex) uses only `sensing_*` tools.
- **Cloud / Control-enabled**: generated instructions include both `sensing_*` and `control_*` calls.

`init-project` always writes the same managed RoBrain block into `AGENTS.md` at the project root (for Codex CLI and any tool that reads AGENTS.md). If Codex CLI is installed (`~/.codex/`), `robrain install` also registers `robrain-sensing` in `~/.codex/config.toml` (use `--editor codex` to configure Codex only).

For Claude Code, `init-project` also merges a plugin recommendation into `.claude/settings.json` so teammates who trust the repo get an install prompt from Claude Code itself. Skip with `--skip-claude-plugin`. Details: [plugins/claude-code/README.md](../plugins/claude-code/README.md).

#### Where the project id comes from

The id is, in order: **`--project-id`** if you pass it → an id pinned in this repo's editor files (`CLAUDE.md` / `AGENTS.md` / `.cursor/rules/robrain.mdc`, including at the repo root when you run from a monorepo subdirectory) → a deterministic hash of the directory path. **Adoption stops at the git repo boundary**: an id found *above* your repo (say a stray `~/AGENTS.md`) is reported as a hint, never silently joined — pass `--project-id <id>` to join it deliberately. `init-project` also refuses to initialize your home directory or a directory with no project markers (`.git`, `package.json`, …) unless you pass **`--force`** — this keeps `robrain install` run from the wrong directory from minting a junk project.

Cloud installs configure Sensing in thin mode (`ROBRAIN_MODE=cloud`): turns ship raw to the managed API, which runs the calibrated extractor server-side. `robrain doctor` and `robrain status` understand this mode — a missing local key is not an error in cloud mode.

#### CLI on your `PATH` (optional)

If you prefer not to use `npx` every time, install the package globally, then use the `robrain` command directly:

```bash
npm install -g robrain
```

Open a **new** terminal, or in zsh run `rehash` so your shell picks up the new binary. Then:

```bash
robrain install --self-hosted
# …and the same for other commands: robrain init-project, robrain review, etc.
```

If you get `command not found: robrain`, either use `npx robrain …` or ensure your global npm `bin` directory is on your `PATH` (see `npm prefix -g`).

#### Cursor-specific setup (most reliable path)

`robrain init-project` automatically writes `.cursor/rules/robrain.mdc` with
`alwaysApply: true`, so Cursor loads the RoBrain session-lifecycle instructions
every session. No copy-paste step is required.

To verify:

```bash
cat .cursor/rules/robrain.mdc
```

**If decisions stop landing:** the rule file is present, but Cursor's agent
sometimes ignores rule content turn-to-turn. Check the Cursor MCP panel for the
`robrain-sensing` server status, then see
[Decisions captured in the editor but `robrain review` shows nothing](https://github.com/adelinamart/robrain/blob/main/docs/troubleshooting.md#decisions-captured-in-the-editor-but-robrain-review-shows-nothing-silent-401).

Adding more rules will not fix a compliance gap. That is a Cursor-side behavior
that Rory Plans cloud layers additional safeguards against (see
[Free / self-hosted vs Rory Plans cloud](https://github.com/adelinamart/robrain/blob/main/docs/concepts.md#free--self-hosted-vs-rory-plans-cloud)).

### Codex CLI setup

`robrain install` (or `robrain install --editor codex`) writes a marker-bounded
`robrain-sensing` block into `~/.codex/config.toml`, including a `[hooks]` section
that points at scripts under `~/.robrain/hooks/codex/` (SessionStart, UserPromptSubmit,
Stop — same lifecycle as the Claude Code plugin). Codex asks you to **trust the hooks**
on first run. `init-project` always updates `AGENTS.md` at the project root with the
same session-lifecycle instructions as `CLAUDE.md`.

To verify:

```bash
grep -A2 'robrain-sensing' ~/.codex/config.toml
grep -A6 '\[hooks\]' ~/.codex/config.toml    # SessionStart / UserPromptSubmit / Stop paths
grep 'project_id=' AGENTS.md
codex mcp list   # optional — confirm robrain-sensing is enabled
```

Restart the Codex CLI session after install so it reloads MCP config and hooks. If captures
stop landing, check `PERCEPTION_API_KEY` in the managed block (see [troubleshooting](https://github.com/adelinamart/robrain/blob/main/docs/troubleshooting.md)) and confirm the agent is following the RoBrain section in `AGENTS.md`.

## Upgrading

When a new RoBrain release is out, update every layer you installed: the **CLI** (`npx` or global), the **Perception Docker image**, and **editor MCP configs**. Postgres data and your `.env` secrets stay in place — you are not reinstalling from scratch.

**Maintainers:** see **[docs/release.md](release.md)** for the full tag → GHCR → npm → MCP registry checklist (including the release guard).

Check what you are running: `npx robrain --version`. Compare with [GitHub — Releases](https://github.com/adelinamart/robrain/releases) or the latest `main` branch.

### No-clone stack (`robrain up`)

```bash
npx robrain@latest up --tag <version>    # pull new Perception image; same ~/.robrain/stack/.env
npx robrain@latest install --self-hosted   # refresh editor MCP configs + sensing bundle
```

`robrain up` recreates the Perception container from the new GHCR image — that is what applies startup DB migrations (a `docker pull` alone leaves the old process running). Fully quit and reopen editors after install (`Cmd-Q` on macOS, then reopen).

### Self-hosted from a clone (typical)

From the **robrain repo root** (same directory as `docker/` and `.env`):

```bash
git pull
pnpm install && pnpm build
pnpm docker:up:build
pnpm robrain install --self-hosted --repo-root "$(pwd)"
```

| Step | Why it matters |
|------|----------------|
| `git pull` + `pnpm build` | Picks up CLI, Sensing MCP, and shared package changes |
| `pnpm docker:up:build` | Rebuilds Perception and applies startup DB migrations — **pulling code alone leaves the old container running** |
| `robrain install --self-hosted` | Refreshes MCP server paths and env in Cursor, Claude Code, Codex, and Copilot |
| **Fully quit and reopen editors** | Closing a chat does not reload the MCP child process or its environment (`Cmd-Q` on macOS, then reopen) |

Application repos usually **do not** need `init-project` again. Re-run it only if release notes call out changes to `CLAUDE.md`, `AGENTS.md`, or `.cursor/rules/robrain.mdc`.

More detail on stale containers and schema drift: [Troubleshooting — Stale Perception Docker image](https://github.com/adelinamart/robrain/blob/main/docs/troubleshooting.md#stale-perception-docker-image-migrations--schema-out-of-sync).

### Global CLI (`npm install -g robrain`)

```bash
npm install -g robrain@latest
npx robrain up --tag latest          # if you use the no-clone stack
npx robrain install --self-hosted    # refresh editor configs + sensing bundle
```

For the **clone path**, a global CLI update alone is not enough — Perception still requires `pnpm docker:up:build` from the repo:

```bash
cd /path/to/robrain
git pull && pnpm install && pnpm build
pnpm docker:up:build
pnpm robrain install --self-hosted --repo-root "$(pwd)"
```

### Verify after upgrading

```bash
curl -sf "http://localhost:${PERCEPTION_PORT:-3001}/health"
npx robrain status
```

If captures or review behave oddly after an upgrade, see [Troubleshooting](https://github.com/adelinamart/robrain/blob/main/docs/troubleshooting.md).

## Why does this code exist?

The judgment layer pays off when you need file-scoped history — decisions plus vetoes, not just “we use Zustand”:

```bash
$ npx robrain explain src/store/cart.ts

  src/store/cart.ts — 3 decisions

  • Chose Zustand over Redux (re-render performance issues in cart) — Mar 15 2024
  • Chose optimistic updates over server-confirmed writes (felt slow to users) — Apr 2 2024
  • Chose normalised shape over nested objects — Apr 18 2024

  Tip: add --why for full rationale and rejected alternatives
```

With `--why` for the full picture:

```bash
$ npx robrain explain src/store/cart.ts --why

  src/store/cart.ts — 3 decisions

  Mar 15 2024  Use Zustand for state management
               because: Redux caused re-render performance issues in cart
               rejected: Redux (re-render perf), MobX (team unfamiliar)

  Apr 2 2024   Chose optimistic updates
               because: server-confirmed felt slow to users
               rejected: pessimistic updates (bad UX on slow connections)

  Apr 18 2024  Chose normalised shape over nested objects
               because: query performance at scale
```

Works on files, directories, or any path RoBrain has seen in a session. With Synthesis-fed `planning_blocks`, the same command can surface topic-level truth and cross-corpus conflicts the reactive path never linked.

---

## CLI commands

All commands accept `--help` for full flag details. Repo-level `pnpm` scripts live in `package.json`; CLI commands live in `packages/cli`.

| Command | What it does |
|---------|-------------|
| `npx robrain up` | Start Postgres + Perception from the published GHCR image (no clone); writes `~/.robrain/stack/` |
| `npx robrain up --tag <tag>` | Perception image tag (default: CLI version) |
| `npx robrain up --image <image>` | Full image override (wins over `--tag`) |
| `npx robrain down` | Stop the `robrain up` stack; data volume `robrain_postgres_data` is preserved |
| `npx robrain mcp` | Run the bundled Sensing MCP server over stdio (portable `mcp.json` / MCP directory configs; reads Perception from `~/.robrain/config.json`) |
| `pnpm install:self-hosted` | Build everything + run `robrain install --self-hosted --repo-root .` in one shot |
| `pnpm build` | Compile all workspace packages (`pnpm -r build`) — run after `pnpm install` in the robrain clone |
| `pnpm docker:up` | Start Postgres + Perception (uses `.env`) |
| `pnpm docker:up:build` | Same, but force a rebuild of Perception |
| `pnpm docker:build` | Rebuild Perception image without starting |
| `pnpm docker:down` | Stop the stack |
| `pnpm synthesis:build` | Compile `@robrain/synthesis` before running it |
| `pnpm synthesis:dry-run` | Run Synthesis with `SYNTHESIS_DRY_RUN=true` (no DB writes) |
| `npx robrain install --self-hosted` | Wire Sensing MCP into detected editors (Claude Code, Cursor, Codex, Copilot); then runs **`init-project` in the current directory** by default |
| `npx robrain install --hermes` | Install the bundled Hermes memory-provider plugin into `$HERMES_HOME/plugins/robrain` (combine with `--self-hosted`) |
| `npx robrain install [--token <token>]` | Cloud mode (default when `--self-hosted` is absent): authenticates against Rory Plans, provisions the managed API, wires editors as thin clients — no local LLM/embedding keys needed. Token from roryplans.ai → profile → API tokens (or set `RORY_TOKEN`). Each machine gets its own key, up to ten per account: installing on a second machine leaves the first working, installing again on the same machine replaces only that machine's key, and a key unused for 90 days is revoked the next time you install anywhere |
| `npx robrain install --editor <claude-code\|cursor\|copilot\|codex>` | Target a specific editor instead of all detected |
| `npx robrain install --perception-url <url>` | Override Perception URL for self-hosted (default `http://localhost:3001`) |
| `npx robrain install --repo-root <path>` | Dev override: symlink/copy sensing-mcp from the clone (replaces any package-copied bundle; or set `ROBRAIN_REPO`) |
| `npx robrain install --skip-init-project` | Wire editors only — do not run **`init-project`** in the current directory after install |
| `npx robrain init-project` | Warm-start memory from package.json, README, git log; recommends the Claude Code plugin in `.claude/settings.json` ; on cloud installs with VS Code, writes RoBrain's servers to the repo's root `.mcp.json` (read by GitHub Copilot and Claude Code) — see [RoBrain in VS Code](vscode-copilot.md) (setup, files, complete removal) |
| `npx robrain init-project --project-id <id>` | Override the auto-derived project ID (useful after `projects merge`) |
| `npx robrain init-project --skip-claude-plugin` | Do not write the RoBrain plugin recommendation to `.claude/settings.json` |
| `npx robrain init` | Alias for `init-project` |
| `npx robrain projects list` | List Perception projects with session/decision counts (recover phantom ids) |
| `npx robrain projects merge <from-id> <to-id>` | Merge one project id into another in the database |
| `npx robrain capture show` | Show what the classifier stores for this project: capture mode, confidence threshold, extra memory kinds, and the plain-language instructions. Settings live on Perception, so every teammate's Sensing uses the same ones. Defaults are the stock classifier (decisions and their rejected alternatives) |
| `npx robrain capture set --instructions "..."` | Plain-language rules for what to store or skip, appended to the extraction prompt (max 2000 characters; `--instructions-file <path>` reads them from a file, `--clear-instructions` removes them). Output stays the same JSON schema, so vetoes, dedup, and review keep working |
| `npx robrain capture set --mode <strict\|broad>` | **`strict`** (default): the keyword gate decides which turns reach the model (roughly 1 in 20). **`broad`**: every turn with a non-trivial user message reaches the model, so instructions can ask for things no keyword announces. Broad costs one extraction call per turn on your own LLM key |
| `npx robrain capture set --min-confidence <0..1>` | Store only extractions at or above this confidence for this project (stock **0.60**; `--reset-min-confidence` goes back). Higher = less noise, lower = more captures |
| `npx robrain capture set --add-kind "<name>: <description>"` | Store another kind of memory besides decisions, e.g. `--add-kind "run: The outcome of an agent run: what ran, when, and whether it succeeded."` (repeatable, max 8; `--remove-kind <name>`, `--clear-kinds`). Each entry of a kind carries a short **subject**; a newer entry whose subject matches an older one (same content words, or one contains the other) replaces it, so a kind can hold changing state. Only decisions carry vetoes; other kinds appear in the always-on summary under "Other memory" and in `review --kind <name>` |
| `npx robrain search "<query>"` | Semantic search over stored memory, for people: the same ranking `inject` uses (similarity, file overlap, recency, approval), printed with who decided each row and when. `--limit <n>`, `--kind <name>`, `--project-id <id>`, `--json`. On RoBrain cloud each result also says which agents it was pushed to, or that it was not |
| `npx robrain rules add "<rule>"` | Write a rule by hand. Stored like a captured decision (same vetoes, summary, review, dedup) with confidence **1.0**, approved on insert, and your git `user.email` as the author. `--because "..."`, `--rejected "option: reason"` (repeatable), `--kind <name>` and `--subject <text>` for a kind the project declared, `--project-id <id>`, `--email <addr>`. A hostile-looking rule is quarantined like any capture |
| `npx robrain promote <decision-id> --to production-agents\|tag:<tag>\|<project-id>` | **RoBrain cloud only.** Push a decision to every production agent in the org, to every agent with one tag (`tag:email`, including agents registered later), or into one project, keeping who decided it, when, and which decision it came from. Coding projects read org rules only if opted in. Admin keys only. Self-hosted RoBrain keeps one project, so the command explains that and exits |
| `npx robrain projects create <id> [--name <name>] [--tag <tag>]…` | Create a project that is not tied to one repository: a team can share one id across several repos (`ROBRAIN_PROJECT_ID`, or `--project-id` on `capture`, `search` and `rules`), or keep one per team. Upserts on both editions; on cloud it belongs to your org |
| `npx robrain projects tag <id> [tags...]` | **RoBrain cloud.** Show or set a project's tags: what kind of agent it is (`email`, `support`, `eu`), so `promote --to tag:<tag>` reaches it. A production agent's effective tags are the declared ones plus the ones derived from the tools it uses (see `tags map`) minus the ones an admin removed with `--suppress <tag>` (`--unsuppress` undoes that). Changing a production agent's tags needs an admin key. Self-hosted Perception has no tags |
| `npx robrain tags map [add\|remove "<tool pattern>" <tag>]` | **RoBrain cloud, admins.** The org's tool → tag mapping, e.g. `add "send_email*" email`, `add "calendar.*" scheduling`. An agent reports the tools it calls (the eve provider does this on every turn; the Rory Plans UI sends them at creation); once a tool matching a pattern has been used in three turns the tag applies, for agents registered later too. Patterns are tool names with `*` wildcards |
| `npx robrain audit` | **RoBrain cloud.** The governance ledger, newest first: who registered an agent, wrote or pushed a rule, changed tags, the tool mapping or capture settings, or created or revoked an agent key, and when. Every org member can read it. `--action <name>`, `--project-id <id>`, `--limit <n>` (default 30, max 200), `--before <date>` to page back (a date, or the value the previous page printed), `--json`. Self-hosted has no ledger and says so. |
| `npx robrain agent-keys create <name>` | **RoBrain cloud, admins.** A key for one production agent, e.g. `agent-keys create support-bot`. The key is printed once: set it as `ROBRAIN_API_KEY` where the agent runs. An agent key always acts as a member, even when an admin creates it: the agent reads, captures and registers its project, and cannot write rules, push decisions, change tags or manage keys. It belongs to the admin who created it and stops working when that admin loses access to the org. `agent-keys list` shows each key's owner, when it was created and last used, and whether it still works (`--all` includes revoked ones); `agent-keys revoke <name-or-id>` ends one. Creating and revoking land in `robrain audit`. Up to 50 keys in use per org, one per name. Self-hosted has a single shared key and says so. |
| `npx robrain lineage <decision-id>` | **RoBrain cloud.** The history of one decision, oldest first: what it replaced, what replaced it, and which still stand. `--json` prints the raw chain and relations. On self-hosted, `review --history` shows retired decisions next to their replacements. |

### Project ids: a naming convention

Project ids are what you pin with `ROBRAIN_PROJECT_ID` or `--project-id`; they are lowercase, `[a-z0-9._-]`, and on cloud they belong to one org. Four shapes are in use:

| Shape | Who creates it | Example |
|---|---|---|
| `<12 hex>` | `robrain init-project` from a repository (derived from the path or git remote; pass `--project-id` to choose your own) | `5a8ff3c609de` |
| `repo-<name>` or `team-<name>` | `robrain projects create`, for one repository under a readable name, or one project a team shares across repos | `team-payments` |
| `agent-<slug>-<8 hex>` | the eve provider, one per production agent (`agent: "rory-planner"`); pin with `agent: { name, id }` | `agent-rory-planner-3f9a1c2b` |
| `org-rules-<org id>[.<tag>]` | RoBrain cloud, never a client: the org's governance project, and one per tag that has had a rule pushed to it | `org-rules-…-….email` |

Which project a coding session writes to is the developer's choice per repo; what reaches the org's production agents is an admin's choice per decision (`robrain promote`).
| `npx robrain capture test --file <turns.jsonl>` | Dry run: what would the settings capture from sample turns (one `{"user_message": "...", "claude_reply": "..."}` per line, max 20)? Shows per turn whether the gate let it through and what would be stored. Pass the same flags as `set` to try unsaved settings; **`--compare`** also runs the saved ones. Nothing is stored. Single turn: `--user "..." --reply "..."` |
| `npx robrain review` | Inspect, edit, or delete captured decisions; conflict **“keep”** can persist a **`related_to`** edge when Perception returns a counterpart id so Synthesis stops re-flagging the pair |
| `npx robrain review --session <id>` | Review a specific session (default: last session) |
| `npx robrain review --all` | Show all active decisions, not only the last session |
| `npx robrain review --limit <n>` | Max decisions to fetch (default: **20**) |
| `npx robrain review --history` | Show full decision lifecycle including superseded decisions |
| `npx robrain review --approve-all` | Bulk-approve every reviewable decision in the current fetch (no prompts per row) |
| `npx robrain review --quarantined` | Show only decisions held by trust screening, to release or reject one by one (they are never approved in bulk) |
| `npx robrain export-memory` | Export approved decisions into Claude Code auto-memory files; optional **`--cwd`** / **`--project-id`** for non-interactive paths (Synthesis F2) |
| `npx robrain export-memory --dry-run` | Preview the file plan without touching disk |
| `npx robrain export-memory --include-unreviewed` | Also export decisions not yet approved (not recommended) |
| `npx robrain export-memory --to <dir>` | Write to a custom memory dir instead of `~/.claude/projects/<slug>/memory` |
| `npx robrain export-memory --ledger` | Also write a single git-committed decisions ledger (default: `<project>/decisions.md`); DB is source of truth — file is regenerated each run |
| `npx robrain export-memory --ledger <path>` | Same as `--ledger`, but write to a custom path under the project root (e.g. `docs/decisions.md`) |
| `npx robrain export --format interchange` | Dump the full decision corpus (lifecycle included) as JSONL, one memory per line, format **`robrain-memory/v1`** — spec in [docs/memory-interchange.md](https://github.com/adelinamart/robrain/blob/main/docs/memory-interchange.md). JSONL goes to stdout (pipe-friendly); status to stderr |
| `npx robrain export --format interchange --out <file>` | Same, written to a file instead of stdout; optional **`--cwd`** / **`--project-id`** |
| `npx robrain outcomes` | Scan git history for revert commits (subject starts with **`Revert`**), match them to stored decisions by file overlap + 90-day window, and record **`revert`** outcomes (lowers `historical_relevance`, flags the decision for review) |
| `npx robrain outcomes --since <ref\|date>` | Scan window: a git ref (**`<ref>..HEAD`**) or a date git understands (default: **"30 days ago"**) |
| `npx robrain outcomes --dry-run` | Show matched decisions without recording anything |
| `npx robrain outcomes record <decision-id> --outcome <revert\|incident\|confirmed>` | Manually record an outcome; optional **`--evidence "<text>"`** (commit hash, incident link) |
| `npx robrain inject` | Get formatted context to paste into Claude Code |
| `npx robrain inject --query "..."` | Semantic search for relevant decisions |
| `npx robrain inject --files "..."` | Get decisions about specific files |
| `npx robrain inject --copy` | Copy output directly to clipboard |
| `npx robrain inject --all` | Request up to **100** decisions (server cap): all **unreviewed** without `--query`, or a wider semantic pool with `--query` |
| `npx robrain inject --limit <n>` | Cap how many decisions are returned (default: **5**) |
| `npx robrain check "<proposal>"` | Pre-commit veto scan: does the proposal mention a previously **rejected** option? Deterministic word-boundary match against `rejected[]` (same scan the editor hooks run pre-task) — no LLM, sub-second. Exit **0** clean, **1** on match (scriptable: `robrain check "..." && apply`), **2** if Perception unreachable |
| `npx robrain check "<proposal>" --conflicts` | **RoBrain cloud.** Also asks for the semantic conflict verdict: does the proposal contradict a stored decision even when it names no rejected option? Contradictions exit **1** like a rejection match; related decisions are listed as context. One model call at most, so it is opt-in. Self-hosted runs the rejection scan only and says so. |
| `npx robrain doctor` | Run install diagnostics for editors, MCP wiring, and Perception connectivity |
| `npx robrain explain <file>` | Answer "why does this code exist?" for any file |
| `npx robrain explain <file> --why` | Full rationale + rejected alternatives per decision |
| `npx robrain explain <file> --copy` | Copy explain output to the clipboard |
| `npx robrain rule --add "..."` | Add a Planning rule (**Rory Plans cloud** — requires `planningUrl` in config) |
| `npx robrain rule --list` | List rules from Planning **`GET /facts`** when cloud is configured; OSS-only prints guidance |
| `npx robrain rule --type <type>` | When using **`--add`**, set rule type: **`always_include`**, **`always_exclude`**, or **`preference`** (default: **`preference`**) |
| `npx robrain status` | Auth + Perception/Planning health + **active decision count** for the current project |
| `npx robrain logout` | Clear locally stored credentials (Rory Plans token / install state) |
| `pnpm synthesis:run` | **[Synthesis](https://github.com/adelinamart/robrain/blob/main/docs/concepts.md#synthesis)** — batch job from **robrain repo root** (`pnpm` must resolve `@robrain/synthesis`) |
| `npx robrain synth` | **Self-hosted only** — on Rory Plans cloud, judgment runs server-side and the command says so instead of running. Optional **`--dry-run`**, **`--full`**, **`--lookback <n>`**, **`--project <id>`**. No clone needed — runs the Synthesis bundle shipped with the CLI and falls back to `~/.robrain/stack/.env` for `DATABASE_URL` + keys after `robrain up`. A robrain checkout (**`ROBRAIN_REPO`**, or cwd) takes precedence when present. |

