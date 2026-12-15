# AGENTS.md

This file provides guidance to AI coding agents (Claude Code, Codex, and others) when working with code in this repository. `CLAUDE.md` is a symlink to this file.

## What this is

AI Kit is a Bun CLI that centralizes AI skills (Agent Skills standard `SKILL.md`) and MCP server configs in a single repo, then installs them to Claude Code, Codex, Pi, or OpenCode — per-repo or globally.

## Commands

```bash
bun test              # run all tests
bun run typecheck     # tsc --noEmit
bun run lint          # oxfmt --check + oxlint
bun link              # link ai-kit as global CLI command
```

## Architecture

**Entry point:** `src/cli.ts` — parses args via `parseFlags()`, routes to command handlers. Wrapped in `import.meta.main` guard so imports don't trigger side effects.

**Config loading (`src/config.ts`):**

- `loadSkills()` — scans `skills/` for subdirs with `SKILL.md`, parses YAML frontmatter
- `loadMcps()` — combines external MCPs from `mcps/*.json` + local servers from `servers/*/index.ts`
- `mcps/*.json` may add `setup: { command, args, creates }`: a one-time install step (e.g. a pinned package under `~/.ai-kit/mcps/`) so launch needs no network. `src/mcp-setup.ts` runs it from `install`/`sync` under a per-setup lockfile in `~/.ai-kit/locks/`, at most once per run. A setup is ready when state's `mcpSetups` holds its command-line hash and its `creates` path exists; until then `install` and `config install` don't publish that MCP (the target keeps its old entry) and `install`/`sync` exit non-zero so `watch` retries. Targets never see `setup`; the `bunfig.toml` test preload sets `AI_KIT_SKIP_MCP_SETUP` (setups neither run nor gate)
- `loadServersFrom()` — scans `servers/`, generates McpConfig with `command: "bun", args: ["run", "<absolute-path>"]` and `isLocal: true`
- All loading functions have a `*From(dir)` variant for testability

**Install targets (`src/targets/`):**

- Each target exports `install<Target>(skills, mcps, global, cwd)`
- `claude.ts` — per-repo: `.agents/skills/` + `.mcp.json`; global: `~/.claude/skills/<name>/` (native personal Agent Skills) + `~/.claude.json`, plus `<dir>/.claude.json` for each extra Claude profile dir (a `CLAUDE_CONFIG_DIR`) that `claudeProfileDirs` (`src/claude-profiles.ts`) returns from state's `claudeProfiles` — this installer, the MCP prune in `src/prune.ts`, and the config phase in `src/config-install.ts` (which writes the claude config files into each dir) all call it. A listed dir that doesn't exist is skipped with a warning, never created; a dir dropped from the list keeps the servers and config files last written to it. A global install also prunes leftovers from the old `~/.claude/commands/` layout for the skills in the run
- `codex.ts` — per-repo: `.agents/skills/` + `.codex/config.toml`; global: `~/.agents/skills/` + `~/.codex/config.toml`
- `opencode.ts` — per-repo: `.opencode/skills/` + `opencode.json`; global: `~/.config/opencode/skills/` + `~/.config/opencode/opencode.json`
- `pi.ts` — `.agents/skills/` for both per-repo and global installs, skills only, no MCP support
- Targets receive McpConfig objects and write `mcp.config` as-is — no path transformation needed

**Harness config (`config/` tree):**

- `src/targets/descriptors.ts` — one declarative `DESCRIPTORS` table per target: config root path segments, curated well-known files (for capture), mcp-managed destination files, a `supportsMcps` flag (absorbs Pi's carve-out), and banned config paths (Claude's `commands/`). `configRootFor(target, home)` resolves the absolute root. Path literals that used to be scattered across the target installers live here.
- `src/config-tree.ts` — the deep loader. `loadConfigTreeFrom(dir, machine)` scans `config/`, resolves base + `@<machine>` overlay, deep-merges (defu for JSON, smol-toml for TOML — objects merge, arrays/scalars replace; other file types replace wholesale), and returns per-target file sets. `expandEnvVars` / `findPlaceholders` handle `${VAR}`; `summarizeConfigTreeFrom` powers `ai-kit list`'s config section (raw base paths + overlay applicability).
- `src/structured.ts` — shared JSON/TOML parse/stringify + `structuredKind(relPath)` (the one place that decides a file is JSON, TOML, or opaque bytes). Used by the overlay merge, `owned-keys.ts`, and capture.
- `src/machine-owned.ts` — loads `config/machine-owned.json` (target → file → owned top-level key names) once per config phase into `ownedKeysFor(target, relPath)`; absence returns `[]` everywhere, keeping the feature fully inert with no manifest. Warns and skips a bad entry (unknown target, non-structured file, non-string-array); throws on an unreadable/malformed manifest so a phase never proceeds without splice protection.
- `src/owned-keys.ts` — the two primitives declared keys drive: `stripOwnedKeys` (parse, delete the owned keys, canonical key-sorted re-stringify — used for hashing, so owned-key churn and formatting differences don't count as drift) and `spliceOwnedKeys` (repo content with the destination's state — value or absence — grafted on for each owned key — used for writing, so a sync never resets one). Inverse of the target-side `mergeTargetConfig` MCP-merge helper, which is unrelated and unchanged.
- `src/config-install.ts` — target-agnostic install/drift phase. Expands `${VAR}` (files with unset vars are skipped and reported), then writes with drift-aware overwrite: a destination is overwritten only when its content matches the hash AI Kit last recorded; drifted or never-managed destinations are skipped unless `--force`. The claude target's files also go to each extra Claude profile dir, each destination drift-checked on its own hash (keyed in `configFiles` by absolute destination path; the default root's keys stay relative); a destination whose real path this run already handled — a profile file or directory symlinked to `~/.claude`'s — is skipped unreported and records no hash. A profile's `.claude.json` is never written from the tree (it is the MCP installer's), a profile destination that fails to read or write is reported, not thrown, so the other hashes still reach state, and a listed dir that resolves to `~/.claude` is skipped with a warning. `configPhase` runs inside a global `install` before the MCP merge; `finalizeMcpManagedHashes` re-hashes shared files (codex `config.toml`, opencode `opencode.json`) after the MCP merge so the recorded hash covers the final content and the next sync sees no self-drift. A file with machine-owned keys (`resolveOwnedFile`) is drift-checked and hashed on its stripped form (a legacy raw hash still passes once, migrating state with no manual step) and written via `spliceOwnedKeys` — even under `--force`; `rehashMcpManaged` strips owned keys too when re-hashing after the MCP merge.
- `src/config-capture.ts` — the reverse direction: copies tracked ∪ curated files from a config root into the base tree, strips AI Kit-rendered MCP sections, and warns on `${VAR}` replacement and overlay-contributed values. For a file with machine-owned keys, `restoreOwnedKeys` swaps `spliceOwnedKeys`'s sides so the captured copy keeps the repo's own value (or absence) for each owned key — a machine's value for one never crosses into the repo; an unparseable side skips the file entirely rather than capturing it raw.
- `src/machine.ts` — `resolveMachineFrom` returns the overlay machine name (state override, else normalized hostname); backs `ai-kit config machine [name]`.

**State (`src/state.ts`):** Tracks all installations in `~/.ai-kit/state.json` keyed by `(target, global, path)`. Enables `ai-kit sync` to re-install everywhere. Installations also carry a `configFiles` per-destination content-hash map (drives config drift detection), and state also holds two top-level settings: a machine-name override for overlay selection (`ai-kit config machine`) and `claudeProfiles`, the absolute paths of extra Claude profile dirs that get global MCPs and claude config files (`ai-kit config profiles` prints the list; dir arguments replace it; `--clear` removes it). Older state files lack these fields — no migration needed: the first config-aware install populates `configFiles`, and each setting stays absent until its command sets it.

**External skills (`src/fetch-skill.ts`):** Uses `bunx skills add` (Vercel skills CLI) in a temp dir, copies result to `skills/<name>/`, writes `source.json` alongside.

## Key design decisions

- **Copy, not symlink** — `cpSync()` everywhere for portability
- **Merge, not overwrite** — MCP configs are merged into existing JSON/TOML, preserving non-AI Kit entries
- **Absolute paths for local servers** — resolved at load time in `loadServersFrom()`, written as-is to target configs
- **Synchronous throughout** — `spawnSync()` for external calls, no async/await in core flow
- **Drift-aware config overwrite** — config files overwrite only when the destination matches AI Kit's last recorded hash; drift is reported, `--force` overrides
- **Expand config `${VAR}` at install, MCP `${VAR}` at launch** — config files are materialized concretely (harnesses don't resolve placeholders in settings); MCP placeholders pass through for the harness to resolve
- **`defu` + `smol-toml`** — the two runtime deps, for config deep-merge and TOML serialization (Bun parses TOML natively but can't stringify it)

## Testing patterns

Bun native test runner. Two patterns:

1. **Pure function tests** — `parseFrontmatter`, `parseFlags`, `tomlString`, `buildTomlSection`, `removeTomlSection`
2. **Temp directory tests** — `mkdtempSync` in `beforeEach`, `rmSync` in `afterEach`. Loading functions and target installers use their `*From(dir)` / `cwd` parameter variants.

## Adding a new install target

1. Create `src/targets/<name>.ts` with `export function install<Name>(skills, mcps, global, cwd)`
2. Register in the `TARGETS` map in `src/install.ts`
3. Add a `DESCRIPTORS` entry in `src/targets/descriptors.ts` (config root, curated files, mcp-managed files, `supportsMcps`, banned paths) so config install/capture/list cover the target
