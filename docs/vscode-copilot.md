# RoBrain in VS Code (GitHub Copilot)

How `robrain install` and `robrain init-project` wire GitHub Copilot in VS Code
on a cloud install, what each file holds, and how to remove RoBrain from VS
Code completely.

Self-hosted installs (`install --self-hosted`) keep their older wiring in VS
Code's user-level `mcp.json`. This page covers cloud installs.

## Set up

```bash
npx robrain@latest install
cd /path/to/repo
npx robrain@latest init-project --project-id <id>
```

Then in VS Code: open the repo, trust the folder (Restricted Mode turns off
Copilot's agent tools), and run **Developer: Reload Window**. Do it in every
checkout. Every VS Code profile reads the same repo file, so nothing is needed
per profile.

## What gets written

| File | Written by | Holds |
|------|------------|-------|
| `~/.robrain/config.json` | `install` | Perception and Control URLs and keys (the only copy of the keys) |
| `~/.robrain/mcp/robrain-env.mjs` | `install`, `init-project` | A small preload. It fills the URLs and keys from `config.json` into the server's environment when the environment doesn't set them. It holds no secrets |
| `<repo>/.mcp.json` | `init-project` | `robrain-sensing` and `robrain-control` under `mcpServers`, with only `ROBRAIN_MODE` and `ROBRAIN_PROJECT_ID` in `env`. Read by GitHub Copilot and by Claude Code |
| `<repo>/.github/copilot-instructions.md` | `init-project` | The RoBrain block: session start with the project id, and the rule to stop and ask on results that start with `⚠ ACKNOWLEDGEMENT REQUIRED` or `⚠ CONFLICT` |

A server entry looks like this:

```json
"robrain-sensing": {
  "type": "stdio",
  "command": "node",
  "args": ["--import", "file:///Users/you/.robrain/mcp/robrain-env.mjs", "/Users/you/.robrain/mcp/sensing/dist/index.js"],
  "env": { "ROBRAIN_MODE": "cloud", "ROBRAIN_PROJECT_ID": "<id>" }
}
```

`.mcp.json` has no keys. It does hold absolute paths under your home
directory, so when git doesn't already track `.mcp.json`, `init-project` adds
it to `.git/info/exclude` (local to your clone; `.gitignore` is untouched). If
your team commits `.mcp.json`, `init-project` warns instead: let each developer
run `init-project` rather than committing their RoBrain entries.

Claude Code asks once per repo before it uses servers from `.mcp.json`. Either
answer works: `install` gives Claude Code's user-level entries the same
launch. RoBrain doesn't pre-approve them, because approval is by server name
and would also cover whatever a later commit puts under that name.

### Why the root `.mcp.json`

- **Copilot reads it natively.** VS Code 1.149+ marks every server in
  `.vscode/mcp.json` **Migration available** and offers to move it to the
  root `.mcp.json`. RoBrain 2.8.2 and 2.8.3 wrote `.vscode/mcp.json`;
  re-running `init-project` moves RoBrain out of it (and deletes the file if
  nothing else is in it).
- **No `envFile`.** Copilot's agent runtime ignores `envFile`, so servers
  configured that way started without their keys, and VS Code marked them
  **Partially supported by Copilot**. Pre-release 2.8.2 builds wrote `envFile`
  and a `.env.robrain` keys file; `init-project` deletes `.env.robrain` (only
  if RoBrain wrote it and nothing else uses it).
- **One file for Copilot and Claude Code.** Claude Code reads `.mcp.json`
  too. `install` gives Claude Code's user-level RoBrain entries (in
  `~/.claude.json`) the same command and args, so Claude Code sees one server
  and reports no conflict between the two. The user-level entries stay so
  Claude Code has RoBrain in repos that have no `.mcp.json` yet. Cursor and
  Codex don't read `.mcp.json`; they keep their user-level entries.

### One entry per tool

On a cloud install, `install` removes `robrain-*` from VS Code's user-level
`mcp.json` in **every** profile (`User/mcp.json` and
`User/profiles/<id>/mcp.json`). A user-level entry would register RoBrain in
every workspace of that profile, on top of the repo's.

## Check

```bash
npx robrain doctor
```

The **VS Code (Copilot) wiring** check fails on a RoBrain entry that uses
`envFile` or holds a key, on a missing preload, and on RoBrain wired only in
`.vscode/mcp.json`. It warns about a copy in `.vscode/mcp.json`, in a
user-level `mcp.json`, or a leftover `.env.robrain`. **Claude Code +
.mcp.json** warns when Claude Code's user-level entries launch differently
from the repo's. Each message names the command that fixes it.

In VS Code, **Chat: Open Customizations → MCP Servers** should list
`robrain-sensing` and `robrain-control` once each, under **Workspace**, from
`.mcp.json`, with no "Partially supported" or "Migration available".

## Remove RoBrain from VS Code completely

Use this to go back to plain Copilot, for example between demo rehearsals. Run
it in every checkout. The `jq` steps keep any other servers you have.

```bash
# 1. This repo: the servers, plus leftovers from older wiring
cd /path/to/repo
[ -f .mcp.json ] && jq 'del(.mcpServers["robrain-sensing"], .mcpServers["robrain-control"])' .mcp.json > .mcp.json.tmp && mv .mcp.json.tmp .mcp.json
[ -f .vscode/mcp.json ] && jq 'del(.servers["robrain-sensing"], .servers["robrain-control"])' .vscode/mcp.json > .vscode/mcp.json.tmp && mv .vscode/mcp.json.tmp .vscode/mcp.json
rm -f .env.robrain
```

If `.mcp.json` is left with an empty `mcpServers` and RoBrain created it,
delete it (`rm .mcp.json`). In `.github/copilot-instructions.md`, delete
everything from `<!-- robrain -->` to `<!-- /robrain -->`. Do the same in
`CLAUDE.md` and `AGENTS.md`, and delete `.cursor/rules/robrain.mdc`, if you
also want those clean. Remove the `/.mcp.json` line RoBrain added to
`.git/info/exclude` if you want git to see `.mcp.json` again. When the repo had no RoBrain files to begin with,
`git checkout -- <file>` / `git clean` does the same.

```bash
# 2. Every VS Code profile's user-level mcp.json (macOS paths; Linux: ~/.config/Code/User)
for f in "$HOME/Library/Application Support/Code/User/mcp.json" "$HOME/Library/Application Support/Code/User/profiles/"*/mcp.json; do
  [ -f "$f" ] && jq 'del(.servers["robrain-sensing"], .servers["robrain-control"])' "$f" > "$f.tmp" && mv "$f.tmp" "$f"
done
```

Then, in each VS Code window, run **Developer: Reload Window**. **Chat: Open
Customizations → MCP Servers** should no longer list any `robrain-*` server.

To also remove RoBrain from this machine, which affects every editor:

```bash
rm -rf ~/.robrain
```

Then run `npx robrain install` again to set it back up.
