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
checkout and every VS Code profile you use: each checkout gets its own
`.vscode/mcp.json`, and each profile reads it.

## What gets written

| File | Written by | Holds |
|------|------------|-------|
| `~/.robrain/config.json` | `install` | Perception and Control URLs and keys (the only copy of the keys) |
| `~/.robrain/mcp/robrain-env.mjs` | `install`, `init-project` | A small preload. It fills the URLs and keys from `config.json` into the server's environment when the environment doesn't set them. It holds no secrets |
| `<repo>/.vscode/mcp.json` | `init-project` | `robrain-sensing` and `robrain-control` under `servers`, with only `ROBRAIN_MODE` and `ROBRAIN_PROJECT_ID` in `env` |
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

`.vscode/mcp.json` has no keys, so committing it leaks nothing. It does hold
absolute paths under your home directory, so it is still better to leave it
uncommitted and let each developer run `init-project`.

The file has no `envFile`. Copilot's agent harness ignores `envFile`, so
servers configured that way started without their keys, and VS Code 1.149+
marks them **Partially supported by Copilot**. Builds of 2.8.2 made before
2.8.3 wrote `envFile` and a `.env.robrain` keys file. Re-running `init-project`
migrates those entries and deletes `.env.robrain` (only if RoBrain wrote it and
nothing else in `.vscode/mcp.json` uses it).

### One entry per tool

RoBrain is registered in one place only: the repo's `.vscode/mcp.json`. On a
cloud install, `install` removes `robrain-*` from VS Code's user-level
`mcp.json` in **every** profile (`User/mcp.json` and
`User/profiles/<id>/mcp.json`). A user-level entry would register RoBrain in
every workspace of that profile, and VS Code prefers it over the repo's entry.

`init-project` also removes `robrain-*` from the repo's root `.mcp.json`. VS
Code's **Migrate** action (Customizations → Migrations) writes copies there.
Migrate also copies `env` values, so with an older wiring the keys ended up in
that file, which nothing git-ignores. With both copies, Copilot lists each
RoBrain tool twice.

VS Code may still show **Migration available** next to the RoBrain servers and
offer to move them to `.mcp.json`. It is a suggestion, not an error: the servers
work as they are. Choose **Ignore**. If you migrate anyway, re-run
`init-project`.

## Check

```bash
npx robrain doctor
```

The **VS Code (Copilot) wiring** check fails on a RoBrain entry that uses
`envFile` or holds a key, and on a missing preload. It warns about a copy in the
root `.mcp.json`, in a user-level `mcp.json`, or a leftover `.env.robrain`. Each
message names the command that fixes it, usually `npx robrain init-project`.

In VS Code, **Chat: Open Customizations → MCP Servers** should list
`robrain-sensing` and `robrain-control` once each, under **Workspace**, with no
"Partially supported" warning.

## Remove RoBrain from VS Code completely

Use this to go back to plain Copilot, for example between demo rehearsals. Run
it in every checkout. The `jq` steps keep any other servers you have.

```bash
# 1. This repo: the servers, the instruction block, and leftovers from older wiring
cd /path/to/repo
jq 'del(.servers["robrain-sensing"], .servers["robrain-control"])' .vscode/mcp.json > .vscode/mcp.json.tmp && mv .vscode/mcp.json.tmp .vscode/mcp.json
[ -f .mcp.json ] && jq 'del(.mcpServers["robrain-sensing"], .mcpServers["robrain-control"])' .mcp.json > .mcp.json.tmp && mv .mcp.json.tmp .mcp.json
rm -f .env.robrain
```

In `.github/copilot-instructions.md`, delete everything from `<!-- robrain -->`
to `<!-- /robrain -->`. Do the same in `CLAUDE.md` and `AGENTS.md`, and delete
`.cursor/rules/robrain.mdc`, if you also want those clean. If `init-project`
created any of these files and nothing else is in them, delete the file, or use
`git checkout -- <file>` / `git clean` when the repo had no RoBrain files to
begin with.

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
