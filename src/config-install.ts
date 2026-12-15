import { createHash } from "crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, readlinkSync, realpathSync, writeFileSync } from "fs";
import { homedir } from "os";
import { basename, dirname, isAbsolute, join, sep } from "path";

import { claudeProfileDirs } from "./claude-profiles";
import { loadMcps, type McpConfig } from "./config";
import {
  defaultConfigDir,
  expandEnvVars,
  expandsPlaceholders,
  loadConfigTreeFrom,
  type ConfigFile,
  type ConfigTree,
} from "./config-tree";
import { log } from "./log";
import { resolveMachineFrom } from "./machine";
import { loadMachineOwnedFrom, type MachineOwnedKeys } from "./machine-owned";
import { unreadyMcpSetupsFrom } from "./mcp-setup";
import { spliceOwnedKeys, stripOwnedKeys } from "./owned-keys";
import { findInstallationFrom, saveInstallationTo, STATE_PATH } from "./state";
import { structuredKind, type StructuredKind } from "./structured";
import { mergeCodexMcpsGlobal } from "./targets/codex";
import { configRootFor, DESCRIPTORS, type TargetName } from "./targets/descriptors";
import { mergeOpencodeMcpsGlobal } from "./targets/opencode";

/** Reason a config destination was skipped: it drifted from the last ai-kit write,
 * it exists but ai-kit has never managed it (adoption case, PRD behavior 8), or —
 * for a file with machine-owned keys — it cannot be parsed, so neither the drift
 * comparison nor the splice can run (machine-owned PRD behavior 12). `inaccessible`
 * is a profile copy's destination that failed to read or write (see `profileCopy`). */
export type DriftReason = "drifted" | "unmanaged" | "corrupt" | "inaccessible";

/** One destination left alone this run, with the reason it was skipped. `detail`
 * carries the parse problem for `corrupt` and the I/O error for `inaccessible`,
 * so the report can name it. */
export interface SkippedDrift {
  relPath: string;
  reason: DriftReason;
  detail?: string;
}

export interface InstallConfigOutcome {
  installed: string[];
  skippedDrift: SkippedDrift[];
  /** sha256 of the content written this run, keyed by relPath — entries for
   * written files only, so callers can merge them over previously recorded hashes. */
  hashes: Record<string, string>;
}

export interface InstallConfigFilesOptions {
  /** Hashes ai-kit last recorded for these destinations (state.configFiles). */
  recordedHashes?: Record<string, string>;
  /** Overwrite drifted/unmanaged destinations regardless (PRD behavior 9). */
  force?: boolean;
  /** The top-level keys the machine owns in a given destination, from the config
   * tree's manifest. Defaults to none, which keeps every flow byte-for-byte as it
   * was before machine-owned keys existed. */
  ownedKeysFor?: (relPath: string) => string[];
  /** Real paths (symlinks resolved) of destinations handled so far this run. Each
   * destination's real path is added; see `profileCopy` for who skips on them. */
  handledRealPaths?: Set<string>;
  /** Resolved paths of live Claude state files, which config writes must skip. */
  protectedRealPaths?: ReadonlySet<string>;
  /** The files are an extra Claude profile's copies: a destination resolving to a
   * path in `handledRealPaths` is left alone and reported nowhere, and one that
   * fails to read or write is reported as an `inaccessible` skip instead of
   * throwing, so the hashes of the other writes still reach state. */
  profileCopy?: boolean;
}

const TARGET_NAMES = Object.keys(DESCRIPTORS) as TargetName[];

function sha256(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

/** `path` with every symlink resolved, including those of a not-yet-existing
 * destination's existing ancestors. */
function realDestPath(path: string, seen = new Set<string>()): string {
  // Bun normalizes literal ".." components before realpath; resolve those
  // components only after looking up their parents.
  if (!path.split(/[\\/]/).includes("..")) {
    try {
      return realpathSync(path);
    } catch {
      // Resolve the missing portion relative to its deepest existing ancestor.
    }
  }
  const parent = dirname(path);
  if (parent === path) {
    return path;
  }
  const realParent = realDestPath(parent, seen);
  const candidate = join(realParent, basename(path));
  if (seen.has(candidate)) {
    return candidate;
  }
  let link: string;
  try {
    link = readlinkSync(candidate);
  } catch {
    return candidate;
  }
  seen.add(candidate);
  const target = isAbsolute(link) ? link : `${realParent}${sep}${link}`;
  const realTarget = realDestPath(target, seen);
  seen.delete(candidate);
  return realTarget;
}

/** What to do with one destination that has machine-owned keys: the exact content
 * to write plus the hash to record for it, or the reason to leave it alone. */
type OwnedResolution =
  | { write: { content: string; hash: string } }
  | { skip: { reason: DriftReason; detail?: string } };

/**
 * Drift-check and compose one destination that declares machine-owned keys.
 *
 * Drift passes when the recorded hash matches the destination's *stripped*
 * canonical hash (owned-key churn, e.g. a model switch, is invisible to it) or
 * its raw byte hash — the latter can only mean the file is untouched since a
 * pre-upgrade write, so accepting it migrates a machine's state to the stripped
 * scheme with no manual step (machine-owned PRD behavior 7).
 *
 * The written content is the repo's with the destination's state (value *or*
 * absence) for each owned key grafted back on, which is what keeps a sync from
 * resetting them — under `force` too, since force means "the repo wins over
 * drift" and owned keys are never the repo's to win. A destination that does not
 * exist takes the repo content as-is: repo values seed fresh machines.
 *
 * Every parse runs inside the guard: unparseable content on either side is a skip
 * naming the parse problem, never a crash and never an overwrite (behavior 12).
 */
function resolveOwnedFile(
  repoContent: string,
  dest: string,
  opts: { keys: string[]; kind: StructuredKind; label: string; recorded?: string; force: boolean },
): OwnedResolution {
  const { keys, kind, label, recorded, force } = opts;
  try {
    if (!existsSync(dest)) {
      return { write: { content: repoContent, hash: sha256(stripOwnedKeys(repoContent, keys, kind, label)) } };
    }

    let destBytes: Buffer;
    try {
      destBytes = readFileSync(dest);
    } catch (err) {
      return { skip: { reason: "inaccessible", detail: err instanceof Error ? err.message : String(err) } };
    }
    const destContent = destBytes.toString("utf-8");
    if (!force) {
      if (recorded === undefined) {
        return { skip: { reason: "unmanaged" } };
      }
      if (sha256(stripOwnedKeys(destContent, keys, kind, dest)) !== recorded && sha256(destBytes) !== recorded) {
        return { skip: { reason: "drifted" } };
      }
    }

    const content = spliceOwnedKeys(repoContent, destContent, keys, kind, { repo: label, dest });
    return { write: { content, hash: sha256(stripOwnedKeys(content, keys, kind, dest)) } };
  } catch (err) {
    return { skip: { reason: "corrupt", detail: err instanceof Error ? err.message : String(err) } };
  }
}

/**
 * The hash to record for an mcp-managed destination re-read from disk after a
 * target installer merged its MCP sections in — the same quantity the write path
 * would have recorded for it: the stripped canonical hash when the file has
 * machine-owned keys, the raw content hash otherwise. Recording a raw hash for a
 * file with owned keys would make the next sync's stripped comparison fail and
 * report ai-kit's own merge as drift, on exactly the churning files this feature
 * exists for.
 *
 * A file the installers just parsed and rewrote should always parse here; if it
 * somehow does not, the raw hash is still the honest record of the bytes on disk,
 * so this warns and degrades rather than failing an otherwise complete install
 * (the next run reads the file as drifted and says so).
 */
function rehashMcpManaged(dest: string, keys: string[]): string {
  const content = readFileSync(dest, "utf-8");
  const kind = keys.length > 0 ? structuredKind(dest) : null;
  if (kind === null) {
    return sha256(content);
  }
  try {
    return sha256(stripOwnedKeys(content, keys, kind, dest));
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    log.warn(`Recorded a whole-file hash for ${dest} after the MCP merge: ${detail}`);
    return sha256(content);
  }
}

/**
 * Write a config file set under `rootDir`, creating parent directories, with
 * drift-aware overwrite (PRD behaviors 7, 8, 9):
 *
 * - Destination missing → write.
 * - Destination present and its content matches the recorded hash → overwrite
 *   freely (the repo version wins silently).
 * - Destination present and its content differs from the recorded hash → skip
 *   (drifted). No recorded hash for an existing destination → skip (unmanaged,
 *   the adoption case).
 * - `force` → write regardless.
 *
 * Every write records the sha256 of the exact content written, so consecutive
 * installs with no external change report zero drift (idempotent).
 *
 * A file the manifest declares machine-owned keys for takes the variant of all
 * this in {@link resolveOwnedFile}: its comparison and its recorded hash are over
 * the content with those keys stripped, and its write splices the destination's
 * state for them back in. Only such files are ever parsed — everything else, this
 * feature included, is byte-for-byte the flow above.
 */
export function installConfigFiles(
  files: ConfigFile[],
  rootDir: string,
  options: InstallConfigFilesOptions = {},
): InstallConfigOutcome {
  const recordedHashes = options.recordedHashes ?? {};
  const force = options.force ?? false;
  const ownedKeysFor = options.ownedKeysFor ?? (() => []);
  const installed: string[] = [];
  const skippedDrift: SkippedDrift[] = [];
  const hashes: Record<string, string> = {};
  const reportInaccessible = (relPath: string, err: unknown, real: string | undefined): void => {
    if (!options.profileCopy) {
      throw err;
    }
    if (real !== undefined) {
      options.handledRealPaths?.delete(real);
    }
    skippedDrift.push({ relPath, reason: "inaccessible", detail: err instanceof Error ? err.message : String(err) });
  };

  for (const file of files) {
    const dest = join(rootDir, file.relPath);
    const real = options.handledRealPaths || options.protectedRealPaths ? realDestPath(dest) : undefined;
    if (real !== undefined) {
      if (options.protectedRealPaths?.has(real)) {
        log.warn(`Skipped config ${file.relPath} → ${dest}: destination resolves to live Claude state at ${real}`);
        continue;
      }
      if (options.profileCopy && options.handledRealPaths?.has(real)) {
        continue;
      }
      options.handledRealPaths?.add(real);
    }
    const keys = typeof file.content === "string" ? ownedKeysFor(file.relPath) : [];
    // Per-key ownership needs parseable text: the manifest loader already rejects
    // other extensions, so the kind check only guards a caller-supplied override.
    const kind = keys.length > 0 ? structuredKind(file.relPath) : null;
    let content = file.content;
    let hash: string;

    if (kind !== null) {
      const resolution = resolveOwnedFile(file.content as string, dest, {
        keys,
        kind,
        label: file.relPath,
        recorded: recordedHashes[file.relPath],
        force,
      });
      if ("skip" in resolution) {
        if (resolution.skip.reason === "inaccessible" && real !== undefined) {
          options.handledRealPaths?.delete(real);
        }
        skippedDrift.push({ relPath: file.relPath, ...resolution.skip });
        continue;
      }
      content = resolution.write.content;
      hash = resolution.write.hash;
    } else {
      if (!force && existsSync(dest)) {
        const recorded = recordedHashes[file.relPath];
        if (recorded === undefined) {
          skippedDrift.push({ relPath: file.relPath, reason: "unmanaged" });
          continue;
        }
        // Hash raw bytes so binary destinations compare correctly; for valid UTF-8
        // text this digests the same bytes the string form did.
        let destBytes: Buffer;
        try {
          destBytes = readFileSync(dest);
        } catch (err) {
          reportInaccessible(file.relPath, err, real);
          continue;
        }
        if (sha256(destBytes) !== recorded) {
          skippedDrift.push({ relPath: file.relPath, reason: "drifted" });
          continue;
        }
      }
      hash = sha256(content);
    }

    try {
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, content);
    } catch (err) {
      reportInaccessible(file.relPath, err, real);
      continue;
    }
    // The write may have created the file a symlinked destination points at, which
    // resolves differently now that it exists.
    options.handledRealPaths?.add(realDestPath(dest));
    installed.push(file.relPath);
    hashes[file.relPath] = hash;

    if (file.mode !== undefined) {
      try {
        chmodSync(dest, file.mode);
      } catch (err) {
        if (!options.profileCopy) {
          throw err;
        }
        const detail = err instanceof Error ? err.message : String(err);
        log.warn(`Could not set config permissions on ${dest}: ${detail}`);
      }
    }
  }

  return { installed, skippedDrift, hashes };
}

export interface ConfigInstallOptions {
  home?: string;
  configDir?: string;
  statePath?: string;
  /** Override drift skips and let the repo version win (PRD behavior 9). */
  force?: boolean;
  /** Environment used to expand `${VAR}` placeholders in file content (PRD
   * behavior 6). Defaults to `process.env`; a test seam. */
  env?: Record<string, string | undefined>;
  /** Machine name for overlay resolution (PRD behavior 5). Defaults to the state
   * override, else the normalized hostname; a test seam so tests never touch the
   * real hostname. */
  machine?: string;
  /** MCP list re-merged into mcp-managed destination files after the config phase
   * rewrites them (PRD behavior 10). Defaults to `loadMcps()`; a test seam so tests
   * never read the real repo `mcps/` tree. */
  mcps?: McpConfig[];
}

/** The result of writing one target's config file set, before state is recorded.
 * Carries enough for the caller to re-hash mcp-managed files after an MCP merge. */
export interface ConfigTargetOutcome {
  /** Resolved Claude profiles for the config writes and subsequent MCP merge. */
  claudeProfiles?: readonly string[];
  installed: string[];
  skippedDrift: SkippedDrift[];
  skippedMissingVar: { relPath: string; missing: string[] }[];
  /** sha256 of the content written this run, keyed by relPath for the config
   * root and by absolute destination path for an extra Claude profile dir.
   * `installed` and `skippedDrift` cover the config root only. */
  hashes: Record<string, string>;
  /** Absolute config-root directory the files were written under. */
  rootDir: string;
  /** Whether the config tree held any files for this target this run. */
  hadFiles: boolean;
  /** This target's slice of the machine-owned manifest, resolved when the phase
   * loaded it. Carried here so the post-merge re-hash strips the same keys the
   * write did without re-reading the manifest (see {@link finalizeMcpManagedHashes}). */
  ownedKeysFor: (relPath: string) => string[];
}

/** Global config state is keyed under `path: undefined` — the same key the main
 * `install --global` uses — so a full install and a config-only install share one
 * entry and sync treats them alike. */
const GLOBAL_PATH = undefined;

/** Re-merge entry points for the targets whose MCP installer shares a destination
 * file with the config tree (codex: config.toml, opencode: opencode.json). */
const MCP_MANAGED_MERGERS: Partial<Record<TargetName, (mcps: McpConfig[], home: string) => void>> = {
  codex: mergeCodexMcpsGlobal,
  opencode: mergeOpencodeMcpsGlobal,
};

function resolveTargets(target: string | undefined): TargetName[] {
  if (!target || target === "all") {
    return TARGET_NAMES;
  }
  if (!TARGET_NAMES.includes(target as TargetName)) {
    throw new Error(`Unknown target: ${target}. Available: ${TARGET_NAMES.join(", ")}, all`);
  }
  return [target as TargetName];
}

function resolveMcpSelection(all: McpConfig[], selection: string[] | undefined): McpConfig[] {
  if (selection === undefined) {
    return all;
  }
  const set = new Set(selection);
  return all.filter((m) => set.has(m.name));
}

/** The user-facing explanation for one skipped destination, including — for a
 * corrupt one — the parse error itself, which names the file and the problem
 * (machine-owned PRD behavior 12). Fixing or removing the destination is the only
 * way forward: `--force` deliberately will not overwrite it, since the machine's
 * owned keys cannot be read out of content that does not parse. */
function driftHint(skip: SkippedDrift, inProfile: boolean): string {
  // `config capture` reads the default config root, so it can't take in a profile's copy.
  const recovery = inProfile
    ? "re-run with --force, or move the edit into the repo's config tree by hand"
    : "capture it, or re-run with --force";
  if (skip.reason === "drifted") {
    return `modified since last install — ${recovery}`;
  }
  if (skip.reason === "unmanaged") {
    return `exists but is not managed by ai-kit — ${recovery}`;
  }
  if (skip.reason === "inaccessible") {
    return `${skip.detail} — fix the destination, then re-run`;
  }
  return `${skip.detail} — fix or remove the destination file, then re-run (--force will not overwrite it)`;
}

/**
 * Expand `${VAR}`, drift-check, and write one target's config file set under its
 * config root. State-free: logs each outcome and returns them; the caller records
 * state. Shared by the standalone `config install` and the global install phase.
 *
 * `${VAR}` is expanded before the drift check so the hash covers the final
 * per-machine content (PRD behavior 6). A file with any unset variable is skipped
 * and reported; siblings still install, and this is not a failure.
 *
 * The machine-owned splice runs last, inside the write: after expansion here and
 * after the overlay merge at tree load, so on an existing machine the destination
 * wins over an overlay's value for an owned key (machine-owned PRD behavior 13).
 */
function writeConfigForTarget(
  target: TargetName,
  files: ConfigFile[],
  opts: {
    home: string;
    recordedHashes: Record<string, string>;
    force: boolean;
    env: Record<string, string | undefined>;
    machineOwned: MachineOwnedKeys;
  },
): ConfigTargetOutcome {
  const rootDir = configRootFor(target, opts.home);

  const expandedFiles: ConfigFile[] = [];
  const skippedMissingVar: { relPath: string; missing: string[] }[] = [];
  for (const file of files) {
    if (typeof file.content !== "string" || !expandsPlaceholders(file.relPath)) {
      expandedFiles.push(file);
      continue;
    }
    const { content, missing } = expandEnvVars(file.content, opts.env);
    if (missing.length > 0) {
      skippedMissingVar.push({ relPath: file.relPath, missing });
      continue;
    }
    expandedFiles.push({ ...file, content });
  }

  const ownedKeysFor = (relPath: string) => opts.machineOwned.ownedKeysFor(target, relPath);
  // Only the claude target fans out to profile dirs, so only it dedupes by real path.
  const handledRealPaths = target === "claude" ? new Set<string>() : undefined;
  const claudeProfiles =
    target === "claude"
      ? claudeProfileDirs(opts.home, true, { relPaths: files.map((file) => file.relPath), hashes: opts.recordedHashes })
      : undefined;
  const protectedRealPaths =
    claudeProfiles && new Set([opts.home, ...claudeProfiles].map((dir) => realDestPath(join(dir, ".claude.json"))));
  const writeUnder = (
    dir: string,
    recordedHashes: Record<string, string>,
    inProfile: boolean,
  ): InstallConfigOutcome => {
    const outcome = installConfigFiles(expandedFiles, dir, {
      recordedHashes,
      force: opts.force,
      ownedKeysFor,
      handledRealPaths,
      protectedRealPaths,
      profileCopy: inProfile,
    });
    for (const relPath of outcome.installed) {
      log.success(`Installed config ${relPath} → ${dir}/${relPath}`);
    }
    for (const skip of outcome.skippedDrift) {
      log.warn(`Skipped config ${skip.relPath} → ${dir}/${skip.relPath}: ${driftHint(skip, inProfile)}`);
    }
    return outcome;
  };

  const outcome = writeUnder(rootDir, opts.recordedHashes, false);
  for (const skip of skippedMissingVar) {
    log.warn(
      `Skipped config ${skip.relPath} → ${rootDir}/${skip.relPath}: unset environment ` +
        `variable(s) ${skip.missing.join(", ")} — set them and re-run`,
    );
  }

  // The same files reach each extra Claude profile dir, drift-checked per
  // destination: a profile's hashes are keyed by absolute destination path, which
  // can never collide with the default root's relPath keys. A destination that
  // resolves to a file already handled this run (a profile file or directory
  // symlinked to `~/.claude`'s) is that same file, so it is neither written again
  // nor reported, and records no hash of its own.
  const hashes = { ...outcome.hashes };
  for (const dir of claudeProfiles ?? []) {
    const recorded: Record<string, string> = {};
    for (const file of expandedFiles) {
      const hash = opts.recordedHashes[join(dir, file.relPath)];
      if (hash !== undefined) {
        recorded[file.relPath] = hash;
      }
    }
    for (const [relPath, hash] of Object.entries(writeUnder(dir, recorded, true).hashes)) {
      hashes[join(dir, relPath)] = hash;
    }
  }

  return {
    claudeProfiles,
    installed: outcome.installed,
    skippedDrift: outcome.skippedDrift,
    skippedMissingVar,
    hashes,
    rootDir,
    hadFiles: files.length > 0,
    ownedKeysFor,
  };
}

export interface ConfigPhaseOptions {
  /** The home directory files are written under. Required — the global `install`
   * flow uses the real home so config lands next to the target installer's MCP
   * merge; tests inject a temp home. */
  home: string;
  configDir?: string;
  statePath?: string;
  force?: boolean;
  env?: Record<string, string | undefined>;
  machine?: string;
  /** The tree already loaded and validated for a global install of all targets. */
  tree?: ConfigTree;
}

/**
 * Run the config phase for one target inside a global `install` (PRD behaviors 1,
 * 10): load the tree, write this target's config files under `home`, and return
 * the outcome. The caller records Claude's hashes before the MCP merge and
 * re-hashes destinations shared with MCPs after merging (via
 * {@link finalizeMcpManagedHashes}). Recorded hashes come from the global
 * (`path: undefined`) entry, the key `install` writes.
 *
 * The machine-owned manifest is read here, once per phase: a malformed one throws
 * rather than letting the phase proceed without splice protection and clobber the
 * machine's own values (machine-owned PRD behavior 10).
 */
export function configPhase(target: TargetName, options: ConfigPhaseOptions): ConfigTargetOutcome {
  const configDir = options.configDir ?? defaultConfigDir();
  const statePath = options.statePath ?? STATE_PATH;
  const env = options.env ?? process.env;
  const machineOwned = loadMachineOwnedFrom(configDir);
  const tree =
    options.tree ?? loadConfigTreeFrom(configDir, options.machine ?? resolveMachineFrom(statePath).name, [target]);
  const files = tree[target];

  if (files.length > 0) {
    log.heading(`Installing config to ${target} (global)`);
  }
  const recordedHashes = findInstallationFrom(statePath, target, true, GLOBAL_PATH)?.configFiles ?? {};
  return writeConfigForTarget(target, files, {
    home: options.home,
    recordedHashes,
    force: options.force ?? false,
    env,
    machineOwned,
  });
}

/**
 * After a target installer's MCP merge, re-hash the mcp-managed destination files
 * the config phase wrote this run so the recorded hash covers the final merged
 * content (PRD behavior 10) — otherwise the next sync sees ai-kit's own MCP merge
 * as drift. Returns the config-phase hash map with those entries updated from disk.
 *
 * A file that is both mcp-managed and machine-owned (Codex's `config.toml` is
 * both) is re-hashed stripped, matching what the write recorded — the owned keys
 * the machine churns must be as invisible to this hash as to that one.
 */
export function finalizeMcpManagedHashes(target: TargetName, outcome: ConfigTargetOutcome): Record<string, string> {
  const hashes = { ...outcome.hashes };
  for (const relPath of DESCRIPTORS[target].mcpManagedFiles) {
    if (!outcome.installed.includes(relPath)) {
      continue;
    }
    const dest = join(outcome.rootDir, relPath);
    if (existsSync(dest)) {
      hashes[relPath] = rehashMcpManaged(dest, outcome.ownedKeysFor(relPath));
    }
  }
  return hashes;
}

/**
 * Install config files for one or all targets from the repo config tree
 * (`ai-kit config install`). Global by definition; records the installation in
 * state under `path: undefined`. `home`/`configDir` are test seams, defaulting to
 * the real home directory and repo `config/`.
 *
 * Standalone wrinkle (PRD behavior 10): writing the repo `config.toml` /
 * `opencode.json` over a destination that already held ai-kit's merged MCP sections
 * would drop them. So after writing an mcp-managed file, this re-runs that target's
 * global MCP merge with the machine's recorded selection and re-hashes the final
 * content, keeping both the repo config and the MCP sections coherent.
 */
export function configInstall(target?: string, options: ConfigInstallOptions = {}): void {
  const targets = resolveTargets(target);
  const home = options.home ?? homedir();
  const configDir = options.configDir ?? defaultConfigDir();
  const statePath = options.statePath ?? STATE_PATH;
  const force = options.force ?? false;
  const env = options.env ?? process.env;
  const machine = options.machine ?? resolveMachineFrom(statePath).name;
  // Read once for the whole run, before anything is written: a malformed manifest
  // must abort every target rather than clobber machine-owned values on the first
  // one (machine-owned PRD behavior 10).
  const machineOwned = loadMachineOwnedFrom(configDir);
  const tree = loadConfigTreeFrom(configDir, machine, targets);

  // Loaded lazily: only targets with a written mcp-managed file need the MCP list,
  // so a config-only tree never reads the repo `mcps/` directory.
  let cachedMcps: McpConfig[] | undefined;
  const allMcps = () => (cachedMcps ??= options.mcps ?? loadMcps());

  let wroteAnything = false;

  for (const t of targets) {
    const files = tree[t];
    if (files.length === 0) {
      continue;
    }
    wroteAnything = true;

    const existing = findInstallationFrom(statePath, t, true, GLOBAL_PATH);
    const recordedHashes = existing?.configFiles ?? {};
    log.heading(`Installing config to ${t} (global)`);
    const outcome = writeConfigForTarget(t, files, { home, recordedHashes, force, env, machineOwned });

    // Restore the MCP sections the config write dropped from mcp-managed dest files,
    // then re-hash so the recorded content matches the final merged file (behavior 10).
    // Only a target that already has an installation record can have had ai-kit MCP
    // sections written — its recorded selection (undefined = all, a list = that
    // subset, [] = none) says which to restore. A target with no record never had
    // MCPs installed, so there is nothing to restore and re-merging would inject
    // MCPs a config-only machine never asked for (see Deviations).
    const finalHashes = { ...outcome.hashes };
    const merger = MCP_MANAGED_MERGERS[t];
    if (merger && existing) {
      for (const relPath of DESCRIPTORS[t].mcpManagedFiles) {
        if (!outcome.installed.includes(relPath)) {
          continue;
        }
        // A setup-backed MCP isn't restored until install/sync has made its setup
        // ready: its new launch command would point at a launcher not there yet.
        const selected = resolveMcpSelection(allMcps(), existing.mcps);
        const unready = unreadyMcpSetupsFrom(statePath, selected);
        for (const name of unready) {
          log.warn(`MCP ${name} not restored to ${relPath}: its setup isn't ready — run ai-kit install or sync`);
        }
        const mcps = selected.filter((m) => !unready.includes(m.name));
        if (mcps.length === 0) {
          continue;
        }
        merger(mcps, home);
        finalHashes[relPath] = rehashMcpManaged(join(outcome.rootDir, relPath), machineOwned.ownedKeysFor(t, relPath));
      }
    }

    saveInstallationTo(statePath, {
      target: t,
      global: true,
      path: GLOBAL_PATH,
      config: true,
      // Fresh entries record explicit empty selections: config-only installs must
      // NOT cause sync to later install all skills/MCPs (undefined means "all").
      // An existing entry keeps its own skills/mcps — mergeSelection ignores these.
      skills: [],
      mcps: [],
      // Hashes for files written this run; mergeConfigFiles keeps untouched
      // destinations' previously recorded hashes.
      configFiles: finalHashes,
      installedAt: new Date().toISOString(),
    });
  }

  if (!wroteAnything) {
    const scope = target && target !== "all" ? ` for ${target}` : "";
    log.info(`No config files to install${scope} — config tree is empty`);
  }
}
