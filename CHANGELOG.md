# Changelog

User-facing changes to the `robrain` CLI and its MCP servers. Release steps are
in [docs/release.md](docs/release.md).

## 2.8.6 — 2026-12-08

- `init-project` seeds the inferred warm-start decisions again. The model
  wraps its JSON answer in a ```json fence, which the parser rejected, so
  every run reported "no decisions inferred" since the warm start was added.
  Seeding stays best-effort: anything unparseable still yields no seeds and
  memory builds from sessions.

## 2.8.5 — 2026-12-08

Fixes to `doctor` and `install` after the 2.8.4 move to the root `.mcp.json`,
plus a smaller `robrain` npm tarball. 2.8.4 was tagged but never published to
npm; its changes below ship in this release.

- `doctor`'s "Editor wiring" check now counts GitHub Copilot as wired when the
  repo's root `.mcp.json` has RoBrain. Before, a cloud install with only VS
  Code failed the check with a hint to re-run `install`, which cannot help.
- `install`'s summary says `init-project` writes the root `.mcp.json`, not
  `.vscode/mcp.json`.
- The `robrain` tarball no longer ships compiled tests or source maps
  (`prepack` rebuilds `dist/` from `tsconfig.publish.json`, as
  `@robrain/shared` already did). Local `build` and `test` are unchanged.

## 2.8.4 — 2026-12-07

VS Code shows no warning at all on the RoBrain servers, and the repo has one
MCP file that GitHub Copilot and Claude Code both read. 2.8.3 was tagged but
never published to npm; its changes below ship in this release.

- `init-project` writes RoBrain's servers to the repo's root `.mcp.json`
  (under `mcpServers`), not `.vscode/mcp.json`. VS Code 1.149+ marks every
  `.vscode/mcp.json` server **Migration available**; the root `.mcp.json` is
  native to Copilot's agent runtime. Same keyless entries and preload as 2.8.3.
- Re-running `init-project` moves RoBrain out of `.vscode/mcp.json` (and
  deletes the file when nothing else is in it), so each tool is listed once.
- Claude Code reads the same `.mcp.json`. `install` gives Claude Code's
  user-level entries the same `node --import …/robrain-env.mjs` launch, so
  Claude Code reports no "defined in multiple scopes" conflict. Claude Code
  asks once per repo before using the servers; either answer works.
- The entries hold this machine's paths, so when git doesn't track
  `.mcp.json`, `init-project` adds it to `.git/info/exclude` (local only). If
  git tracks it, `init-project` warns instead.
- `doctor` fails on RoBrain wired only in `.vscode/mcp.json`, warns on a
  leftover copy there, and warns when Claude Code's user-level entries launch
  differently from the repo's.

## 2.8.3 — 2026-12-07 (tagged, not published to npm)

GitHub Copilot in VS Code gets RoBrain's project id and keys. This release
includes everything prepared for 2.8.2, which was tagged but never published
to npm.

### VS Code (GitHub Copilot)

- `init-project` writes the repo's `.vscode/mcp.json` without `envFile` and
  without keys. Each RoBrain server entry has only `ROBRAIN_MODE` and
  `ROBRAIN_PROJECT_ID` in `env`. It starts Node with
  `--import ~/.robrain/mcp/robrain-env.mjs`, a small preload that fills the
  Perception and Control URLs and keys from `~/.robrain/config.json` when the
  environment doesn't set them. VS Code 1.149+ no longer marks the servers
  "Partially supported by Copilot". Copilot's agent harness ignores `envFile`,
  so before this change the servers started without their keys: Control
  answered "unavailable" and Sensing sent turns to `localhost`.
- Re-running `init-project` migrates RoBrain entries that use `envFile` or hold
  keys. It deletes the `.env.robrain` that pre-release 2.8.2 builds wrote, once
  nothing else uses it. It also removes `robrain-*` copies from the repo's root
  `.mcp.json`. VS Code's **Migrate** action writes those copies, with the keys
  inlined, and they make Copilot list each RoBrain tool twice. Other servers,
  `inputs` and unknown keys are kept. Running it again changes nothing.
- On cloud installs, `install` removes RoBrain from the user-level `mcp.json` of
  **every** VS Code profile, not only the Default profile, so each RoBrain tool
  is registered once, from the repo.
- `doctor` fails on a RoBrain VS Code entry that uses `envFile` or holds a key,
  in the repo or at user level, and on a missing preload. It warns about
  duplicate copies and a leftover `.env.robrain`. Each message says to re-run
  `init-project` (or `install`).
- New guide: [RoBrain in VS Code](docs/vscode-copilot.md), covering setup, the
  files involved, and how to remove RoBrain from VS Code completely.

### From the unpublished 2.8.2

- GitHub Copilot is wired per repo through `.vscode/mcp.json` and
  `.github/copilot-instructions.md`, not through VS Code's user-level
  `mcp.json`.
- The RoBrain block in `CLAUDE.md`, `AGENTS.md`, the Cursor rule and
  `.github/copilot-instructions.md` tells the agent to stop and ask on results
  that start with `⚠ CONFLICT`, as well as `⚠ ACKNOWLEDGEMENT REQUIRED`.
  `doctor` flags blocks written before this rule. Re-run `init-project` to
  update them.
