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
- `claude.ts` — per-repo installs use `.agents/skills/` and `.mcp.json`. Global installs use `~/.claude/skills/<name>/` (native personal Agent Skills) and merge MCPs into `~/.claude.json` and each extra profile's `<dir>/.claude.json`. Config writes, MCP merges, and pruning share the real dirs returned by `claudeProfileDirs`. The lookup skips missing dirs, keeps the first occurrence of each real dir, and warns with both listed paths when skipping a duplicate. A skipped missing profile keeps pending MCP removals in the installed snapshot for the next sync. A dir dropped from the list keeps the servers and config files last written to it. Global installs also prune leftovers from the old `~/.claude/commands/` layout for the skills in the run.
- `codex.ts` — per-repo: `.agents/skills/` + `.codex/config.toml`; global: `~/.agents/skills/` + `~/.codex/config.toml`
- `opencode.ts` — per-repo: `.opencode/skills/` + `opencode.json`; global: `~/.config/opencode/skills/` + `~/.config/opencode/opencode.json`
- `pi.ts` — `.agents/skills/` for both per-repo and global installs, skills only, no MCP support
- Targets receive McpConfig objects and write `mcp.config` as-is — no path transformation needed

**Harness config (`config/` tree):**

- `src/targets/descriptors.ts` — one declarative `DESCRIPTORS` table per target: config root path segments, curated well-known files (for capture), mcp-managed destination files, a `supportsMcps` flag (absorbs Pi's carve-out), and banned config paths, each with the runtime state it holds (Claude's `skills/` and `.claude.json`, a profile's live MCP file). `configRootFor(target, home)` resolves the absolute root. Path literals that used to be scattered across the target installers live here.
- `src/config-tree.ts` — `loadConfigTreeFrom(dir, machine, targets?)` reads and validates the selected targets' base and active overlay trees before any config is written. Objects merge, arrays and scalars are replaced, and other file types are replaced wholesale. `expandEnvVars` and `findPlaceholders` handle `${VAR}`. `summarizeConfigTreeFrom` powers the config section of `ai-kit list`.
- `src/structured.ts` — shared JSON/TOML parse/stringify + `structuredKind(relPath)` (the one place that decides a file is JSON, TOML, or opaque bytes). Used by the overlay merge, `owned-keys.ts`, and capture.
- `src/machine-owned.ts` — loads `config/machine-owned.json` (target → file → owned top-level key names) once per config phase into `ownedKeysFor(target, relPath)`; absence returns `[]` everywhere, keeping the feature fully inert with no manifest. Warns and skips a bad entry (unknown target, non-structured file, non-string-array); throws on an unreadable/malformed manifest so a phase never proceeds without splice protection.
- `src/owned-keys.ts` — the two primitives declared keys drive: `stripOwnedKeys` (parse, delete the owned keys, canonical key-sorted re-stringify — used for hashing, so owned-key churn and formatting differences don't count as drift) and `spliceOwnedKeys` (repo content with the destination's state — value or absence — grafted on for each owned key — used for writing, so a sync never resets one). Inverse of the target-side `mergeTargetConfig` MCP-merge helper, which is unrelated and unchanged.
- `src/config-install.ts` — expands `${VAR}`, reports files with unset variables, and overwrites existing files when their bytes match the recorded hash or `--force` is set. Claude profile hashes use each destination's real path. The default root keeps relative keys. A destination previously keyed only by a symlink appears unmanaged until a `--force` install records its real key. Capture can preserve edits from the default root before that overwrite. If nested profile roots share a destination, the closer root owns its copy. Config destinations that resolve to live Claude state are skipped with a warning. A profile I/O failure is reported and other writes continue. A successful content write records its hash even if setting its permissions fails. Global install saves Claude's config hashes before the MCP merge. `finalizeMcpManagedHashes` hashes shared destinations (Codex `config.toml` and OpenCode `opencode.json`) after MCP merge and prune. Files with machine-owned keys are drift-checked and hashed in their stripped form, with one-time acceptance of a legacy raw hash. `spliceOwnedKeys` preserves destination values even under `--force`.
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
